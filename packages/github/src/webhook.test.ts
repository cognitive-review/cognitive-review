import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { GitHubWebhookError } from './errors';
import type { GitHubWebhookResult } from './types';
import { parseAndVerifyGitHubWebhook } from './webhook';

const WEBHOOK_SECRET = 'synthetic-webhook-secret';
const DELIVERY_ID = '72d3162e-cc78-11e3-81ab-4c9367dc0958';
const BASE_SHA = 'a'.repeat(40);
const HEAD_SHA = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const PREVIOUS_HEAD_SHA = 'd'.repeat(40);
const CREATED_AT = '2026-07-30T10:00:00Z';
const UPDATED_AT = '2026-07-30T10:05:00Z';
const PULL_REQUEST_UPDATED_AT = '2026-07-30T10:04:00Z';

const nullableTimestamp = (value: string | null): string | null => value;

const repository = {
  id: 10_001,
  name: 'synthetic-repository',
  full_name: 'example-org/synthetic-repository',
  private: true,
  archived: false,
  default_branch: 'main',
  owner: {
    id: 20_001,
    login: 'example-org',
  },
};

const repositoryReference = {
  id: repository.id,
  name: repository.name,
  full_name: repository.full_name,
  private: repository.private,
};

const installation = {
  id: 30_001,
  account: {
    id: repository.owner.id,
    login: repository.owner.login,
    type: 'Organization',
  },
  repository_selection: 'selected',
  created_at: CREATED_AT,
  updated_at: UPDATED_AT,
  suspended_at: null,
};

function pullRequestPayload(action = 'opened') {
  const payload = {
    action,
    number: 42,
    installation: { id: installation.id },
    repository,
    pull_request: {
      id: 40_001,
      number: 42,
      title: 'Add a synthetic webhook boundary',
      body: 'Synthetic fixture content only.',
      state: 'open',
      draft: true,
      merged: false,
      user: {
        id: 50_001,
        login: 'synthetic-author',
      },
      base: { sha: BASE_SHA },
      head: { sha: HEAD_SHA },
      html_url:
        'https://github.example/example-org/synthetic-repository/pull/42',
      created_at: CREATED_AT,
      updated_at: PULL_REQUEST_UPDATED_AT,
      closed_at: nullableTimestamp(null),
      merged_at: nullableTimestamp(null),
    },
    ignored_secret: 'must-not-cross-the-boundary',
  };

  return action === 'synchronize'
    ? {
        ...payload,
        before: PREVIOUS_HEAD_SHA,
        after: HEAD_SHA,
      }
    : payload;
}

function reviewPayload(action = 'submitted', state = 'approved') {
  const pullRequest = pullRequestPayload().pull_request;
  return {
    action,
    installation: { id: installation.id },
    repository,
    pull_request: pullRequest,
    review: {
      id: 60_001,
      user: {
        id: 70_001,
        login: 'synthetic-reviewer',
      },
      state,
      commit_id: HEAD_SHA,
      submitted_at: UPDATED_AT,
    },
  };
}

function encodeJson(payload: unknown): Uint8Array {
  const source = JSON.stringify(payload);
  return new TextEncoder().encode(source);
}

function signatureFor(rawBody: Uint8Array): string {
  return `sha256=${createHmac('sha256', WEBHOOK_SECRET)
    .update(rawBody)
    .digest('hex')}`;
}

function requestFor(
  eventName: string,
  rawBody: Uint8Array,
  headers: Readonly<Record<string, unknown>> = {},
): GitHubWebhookResult {
  return parseAndVerifyGitHubWebhook({
    rawBody,
    secret: WEBHOOK_SECRET,
    headers: {
      'x-hub-signature-256': signatureFor(rawBody),
      'x-github-delivery': DELIVERY_ID,
      'x-github-event': eventName,
      ...headers,
    },
  });
}

function parseFixture(
  eventName: string,
  payload: unknown,
): GitHubWebhookResult {
  return requestFor(eventName, encodeJson(payload));
}

function captureWebhookError(callback: () => void): GitHubWebhookError {
  try {
    callback();
  } catch (error: unknown) {
    if (error instanceof GitHubWebhookError) {
      return error;
    }

    throw error;
  }

  throw new Error('Expected a GitHubWebhookError');
}

describe('GitHub webhook request boundary', () => {
  it.each(['opened', 'reopened', 'synchronize', 'ready_for_review'] as const)(
    'normalizes pull_request.%s for business processing',
    (action) => {
      const payload = pullRequestPayload(action);
      payload.pull_request.draft = action !== 'ready_for_review';

      const result = parseFixture('pull_request', payload);

      expect(result).toMatchObject({
        disposition: 'process',
        deliveryId: DELIVERY_ID,
        webhook: {
          event: 'pull_request',
          action,
          previousHeadSha: action === 'synchronize' ? PREVIOUS_HEAD_SHA : null,
          installationId: installation.id,
          repository: {
            id: repository.id,
            ownerId: repository.owner.id,
            owner: repository.owner.login,
            name: repository.name,
            fullName: repository.full_name,
            isPrivate: true,
            isArchived: false,
            defaultBranch: 'main',
          },
          pullRequest: {
            id: payload.pull_request.id,
            number: 42,
            state: 'OPEN',
            isDraft: action !== 'ready_for_review',
            baseSha: BASE_SHA,
            headSha: HEAD_SHA,
            updatedAt: PULL_REQUEST_UPDATED_AT,
            author: {
              id: payload.pull_request.user.id,
              login: payload.pull_request.user.login,
            },
          },
        },
      });
      expect(JSON.stringify(result)).not.toContain(
        'must-not-cross-the-boundary',
      );
    },
  );

  it.each([
    { merged: false, expectedState: 'CLOSED', mergedAt: null },
    {
      merged: true,
      expectedState: 'MERGED',
      mergedAt: UPDATED_AT,
    },
  ] as const)(
    'normalizes closed pull requests with merged=$merged',
    ({ merged, expectedState, mergedAt }) => {
      const payload = pullRequestPayload('closed');
      payload.pull_request.state = 'closed';
      payload.pull_request.merged = merged;
      payload.pull_request.closed_at = UPDATED_AT;
      payload.pull_request.merged_at = mergedAt;

      const result = parseFixture('pull_request', payload);

      expect(result).toMatchObject({
        disposition: 'process',
        webhook: {
          event: 'pull_request',
          action: 'closed',
          previousHeadSha: null,
          pullRequest: {
            state: expectedState,
            closedAt: UPDATED_AT,
            mergedAt,
          },
        },
      });
    },
  );

  it.each([
    {
      missingField: 'before',
      before: undefined,
      after: HEAD_SHA,
    },
    {
      missingField: 'after',
      before: PREVIOUS_HEAD_SHA,
      after: undefined,
    },
  ] as const)(
    'rejects synchronize without $missingField',
    ({ missingField, before, after }) => {
      const payload = {
        ...pullRequestPayload('opened'),
        action: 'synchronize',
        before,
        after,
      };
      const error = captureWebhookError(() =>
        parseFixture('pull_request', payload),
      );

      expect(error.code).toBe('INVALID_PAYLOAD');
      expect(error.issues.map((issue) => issue.path)).toContain(missingField);
    },
  );

  it('rejects synchronize when after does not match the current PR head', () => {
    const payload = {
      ...pullRequestPayload('synchronize'),
      after: MERGE_SHA,
    };
    const error = captureWebhookError(() =>
      parseFixture('pull_request', payload),
    );

    expect(error.code).toBe('INVALID_PAYLOAD');
    expect(error.issues).toContainEqual({
      path: 'after',
      message: 'synchronize after must match pull_request.head.sha',
    });
  });

  it.each([
    {
      invalidField: 'before',
      before: PREVIOUS_HEAD_SHA.slice(0, 12),
      after: HEAD_SHA,
    },
    {
      invalidField: 'after',
      before: PREVIOUS_HEAD_SHA,
      after: HEAD_SHA.slice(0, 12),
    },
  ] as const)(
    'requires a full SHA in synchronize $invalidField',
    ({ invalidField, before, after }) => {
      const payload = {
        ...pullRequestPayload('opened'),
        action: 'synchronize',
        before,
        after,
      };
      const error = captureWebhookError(() =>
        parseFixture('pull_request', payload),
      );

      expect(error.code).toBe('INVALID_PAYLOAD');
      expect(error.issues.map((issue) => issue.path)).toContain(invalidField);
    },
  );

  it.each([
    { action: 'submitted', state: 'approved', expected: 'APPROVED' },
    { action: 'dismissed', state: 'dismissed', expected: 'DISMISSED' },
  ] as const)(
    'normalizes pull_request_review.$action',
    ({ action, state, expected }) => {
      const result = parseFixture(
        'pull_request_review',
        reviewPayload(action, state),
      );

      expect(result).toMatchObject({
        disposition: 'process',
        webhook: {
          event: 'pull_request_review',
          action,
          pullRequest: {
            baseSha: BASE_SHA,
            headSha: HEAD_SHA,
          },
          review: {
            id: 60_001,
            user: { id: 70_001, login: 'synthetic-reviewer' },
            state: expected,
            commitSha: HEAD_SHA,
            submittedAt: UPDATED_AT,
          },
        },
      });
    },
  );

  it.each([
    'created',
    'deleted',
    'suspend',
    'unsuspend',
    'new_permissions_accepted',
  ] as const)('normalizes installation.%s lifecycle events', (action) => {
    const suspendedAt = action === 'suspend' ? UPDATED_AT : null;
    const result = parseFixture('installation', {
      action,
      installation: { ...installation, suspended_at: suspendedAt },
      repositories: [repositoryReference],
    });

    expect(result).toMatchObject({
      disposition: 'process',
      webhook: {
        event: 'installation',
        action,
        installation: {
          id: installation.id,
          account: {
            id: installation.account.id,
            login: installation.account.login,
            type: 'Organization',
          },
          repositorySelection: 'selected',
          suspendedAt,
        },
        repositories: [
          {
            id: repository.id,
            owner: repository.owner.login,
            name: repository.name,
            fullName: repository.full_name,
            isPrivate: true,
          },
        ],
      },
    });
  });

  it.each(['added', 'removed'] as const)(
    'normalizes installation_repositories.%s changes',
    (action) => {
      const added = action === 'added' ? [repositoryReference] : [];
      const removed = action === 'removed' ? [repositoryReference] : [];
      const result = parseFixture('installation_repositories', {
        action,
        installation,
        repository_selection: 'selected',
        repositories_added: added,
        repositories_removed: removed,
      });

      expect(result).toEqual({
        disposition: 'process',
        deliveryId: DELIVERY_ID,
        webhook: {
          event: 'installation_repositories',
          action,
          installation: {
            id: installation.id,
            account: {
              id: installation.account.id,
              login: installation.account.login,
              type: 'Organization',
            },
            repositorySelection: 'selected',
            createdAt: CREATED_AT,
            updatedAt: UPDATED_AT,
            suspendedAt: null,
          },
          addedRepositories: added.map(() => ({
            id: repository.id,
            owner: repository.owner.login,
            name: repository.name,
            fullName: repository.full_name,
            isPrivate: true,
          })),
          removedRepositories: removed.map(() => ({
            id: repository.id,
            owner: repository.owner.login,
            name: repository.name,
            fullName: repository.full_name,
            isPrivate: true,
          })),
        },
      });
    },
  );

  it('ignores irrelevant actions before business-payload validation', () => {
    expect(parseFixture('pull_request', { action: 'labeled' })).toEqual({
      disposition: 'ignored',
      deliveryId: DELIVERY_ID,
      eventName: 'pull_request',
      action: 'labeled',
      reason: 'unsupported_action',
    });
    expect(
      parseFixture('pull_request_review', { action: 'edited' }),
    ).toMatchObject({
      disposition: 'ignored',
      reason: 'unsupported_action',
    });
  });

  it('explicitly ignores unsupported event names', () => {
    expect(parseFixture('push', { ref: 'refs/heads/main' })).toEqual({
      disposition: 'ignored',
      deliveryId: DELIVERY_ID,
      eventName: 'push',
      action: null,
      reason: 'unsupported_event',
    });
  });

  it.each([
    {
      header: 'x-github-delivery',
      value: undefined,
      code: 'MISSING_DELIVERY_ID',
    },
    {
      header: 'x-github-delivery',
      value: 'not-a-guid',
      code: 'MALFORMED_DELIVERY_ID',
    },
    {
      header: 'x-github-event',
      value: undefined,
      code: 'MISSING_EVENT_NAME',
    },
    {
      header: 'x-github-event',
      value: ['pull_request'],
      code: 'MALFORMED_EVENT_NAME',
    },
  ] as const)('rejects invalid $header headers', ({ header, value, code }) => {
    const rawBody = encodeJson(pullRequestPayload());
    const error = captureWebhookError(() =>
      requestFor('pull_request', rawBody, { [header]: value }),
    );

    expect(error).toMatchObject({ code, kind: 'headers' });
  });

  it('validates payload structure only after the action is relevant', () => {
    const error = captureWebhookError(() =>
      parseFixture('pull_request', {
        action: 'opened',
        number: 'not-a-number',
      }),
    );

    expect(error).toMatchObject({ code: 'INVALID_PAYLOAD', kind: 'payload' });
    expect(error.issues.map((issue) => issue.path)).toContain('number');
  });

  it('treats a missing action on a subscribed event as malformed', () => {
    const error = captureWebhookError(() =>
      parseFixture('pull_request', { number: 42 }),
    );

    expect(error).toMatchObject({ code: 'INVALID_PAYLOAD', kind: 'payload' });
    expect(error.issues).toContainEqual({
      path: 'action',
      message: 'action is required for this event',
    });
  });

  it('rejects inconsistent pull request state', () => {
    const payload = pullRequestPayload('closed');
    const error = captureWebhookError(() =>
      parseFixture('pull_request', payload),
    );

    expect(error.code).toBe('INVALID_PAYLOAD');
    expect(error.issues.map((issue) => issue.path)).toContain(
      'pull_request.state',
    );
  });

  it('rejects a malformed JSON body without echoing its contents', () => {
    const rawBody = new TextEncoder().encode('{"token":"do-not-echo"');
    const error = captureWebhookError(() =>
      requestFor('pull_request', rawBody),
    );

    expect(error.code).toBe('MALFORMED_JSON');
    expect(JSON.stringify(error)).not.toContain('do-not-echo');
  });

  it('verifies the signature before parsing headers or JSON', () => {
    const rawBody = new TextEncoder().encode('{invalid-json');
    const error = captureWebhookError(() =>
      parseAndVerifyGitHubWebhook({
        rawBody,
        secret: WEBHOOK_SECRET,
        headers: {
          'x-hub-signature-256': `sha256=${'0'.repeat(64)}`,
        },
      }),
    );

    expect(error.code).toBe('SIGNATURE_MISMATCH');
  });

  it('rejects a review action whose review state does not match', () => {
    const error = captureWebhookError(() =>
      parseFixture(
        'pull_request_review',
        reviewPayload('dismissed', 'approved'),
      ),
    );

    expect(error.code).toBe('INVALID_PAYLOAD');
    expect(error.issues.map((issue) => issue.path)).toContain('review.state');
  });

  it('requires full pull request and review commit SHAs', () => {
    const payload = reviewPayload();
    payload.pull_request.head.sha = 'short-sha';
    payload.review.commit_id = MERGE_SHA.slice(0, 12);

    const error = captureWebhookError(() =>
      parseFixture('pull_request_review', payload),
    );

    expect(error.code).toBe('INVALID_PAYLOAD');
    expect(error.issues.map((issue) => issue.path)).toEqual(
      expect.arrayContaining(['pull_request.head.sha', 'review.commit_id']),
    );
  });
});
