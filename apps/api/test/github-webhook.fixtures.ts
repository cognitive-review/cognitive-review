import { createHmac } from 'node:crypto';

export const WEBHOOK_SECRET = 'synthetic-webhook-secret';
export const DELIVERY_ID = '72d3162e-cc78-11e3-81ab-4c9367dc0958';
export const BASE_SHA = 'a'.repeat(40);
export const HEAD_SHA = 'b'.repeat(40);
export const PREVIOUS_HEAD_SHA = 'c'.repeat(40);
export const CREATED_AT = '2026-07-30T10:00:00Z';
export const UPDATED_AT = '2026-07-30T10:05:00Z';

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

export function pullRequestPayload(
  action: 'opened' | 'synchronize' = 'opened',
  title = 'Add a synthetic webhook endpoint',
): Record<string, unknown> {
  const payload = {
    action,
    number: 42,
    installation: { id: installation.id },
    repository,
    pull_request: {
      id: 40_001,
      number: 42,
      title,
      body: 'Synthetic fixture content only.',
      state: 'open',
      draft: false,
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
      updated_at: UPDATED_AT,
      closed_at: null,
      merged_at: null,
    },
  };

  return action === 'synchronize'
    ? {
        ...payload,
        before: PREVIOUS_HEAD_SHA,
        after: HEAD_SHA,
      }
    : payload;
}

export function pullRequestReviewPayload(
  action: 'dismissed' | 'submitted' = 'submitted',
): Record<string, unknown> {
  const pullRequest = pullRequestPayload()['pull_request'];
  return {
    action,
    installation: { id: installation.id },
    repository,
    pull_request: pullRequest,
    review: {
      id: 60_001,
      user: { id: 70_001, login: 'synthetic-reviewer' },
      state: action === 'dismissed' ? 'dismissed' : 'approved',
      commit_id: HEAD_SHA,
      submitted_at: UPDATED_AT,
    },
  };
}

export function installationPayload(
  action:
    | 'created'
    | 'deleted'
    | 'new_permissions_accepted'
    | 'suspend'
    | 'unsuspend',
): Record<string, unknown> {
  return {
    action,
    installation: {
      ...installation,
      suspended_at: action === 'suspend' ? UPDATED_AT : null,
    },
    repositories: [repositoryReference],
  };
}

export function installationRepositoriesPayload(): Record<string, unknown> {
  return {
    action: 'added',
    installation,
    repository_selection: 'selected',
    repositories_added: [repositoryReference],
    repositories_removed: [],
  };
}

export function encodeJson(payload: unknown, pretty = false): Buffer {
  return Buffer.from(JSON.stringify(payload, null, pretty ? 2 : undefined));
}

export function signatureFor(
  rawBody: Uint8Array,
  secret = WEBHOOK_SECRET,
): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

export function headersFor(
  event: string,
  rawBody: Uint8Array,
  deliveryId = DELIVERY_ID,
): Readonly<Record<string, string>> {
  return {
    'content-type': 'application/json',
    'x-github-delivery': deliveryId,
    'x-github-event': event,
    'x-hub-signature-256': signatureFor(rawBody),
  };
}
