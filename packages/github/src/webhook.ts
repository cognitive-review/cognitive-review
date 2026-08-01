import type { z } from 'zod';

import { GitHubWebhookError, issuesFromZodError } from './errors';
import {
  deliveryIdSchema,
  eventNameSchema,
  installationActionSchema,
  installationPayloadSchema,
  installationRepositoriesActionSchema,
  installationRepositoriesPayloadSchema,
  pullRequestActionSchema,
  pullRequestPayloadSchema,
  pullRequestReviewActionSchema,
  pullRequestReviewPayloadSchema,
  webhookPayloadEnvelopeSchema,
  type InstallationPayload,
  type InstallationRepositoriesPayload,
  type PullRequestPayload,
  type PullRequestReviewPayload,
} from './schemas';
import { verifyGitHubWebhookSignature } from './signature';
import type {
  GitHubInstallation,
  GitHubInstallationRepositoriesWebhookEvent,
  GitHubInstallationWebhookEvent,
  GitHubPullRequest,
  GitHubPullRequestReviewState,
  GitHubPullRequestReviewWebhookEvent,
  GitHubPullRequestWebhookEvent,
  GitHubRepository,
  GitHubRepositoryReference,
  GitHubWebhookIgnoredResult,
  GitHubWebhookRequest,
  GitHubWebhookResult,
} from './types';

type HeaderLookup =
  { readonly found: false } | { readonly found: true; readonly value: unknown };

function findHeader(
  headers: Readonly<Record<string, unknown>>,
  expectedName: string,
): HeaderLookup {
  let value: unknown;
  let found = false;

  for (const [name, candidate] of Object.entries(headers)) {
    if (name.toLowerCase() !== expectedName) {
      continue;
    }

    if (found) {
      return { found: true, value: [value, candidate] };
    }

    found = true;
    value = candidate;
  }

  return found ? { found: true, value } : { found: false };
}

function parseDeliveryId(value: HeaderLookup): string {
  if (!value.found || value.value === undefined || value.value === null) {
    throw new GitHubWebhookError(
      'MISSING_DELIVERY_ID',
      'The X-GitHub-Delivery header is required for idempotent processing',
    );
  }

  const result = deliveryIdSchema.safeParse(value.value);
  if (!result.success) {
    throw new GitHubWebhookError(
      'MALFORMED_DELIVERY_ID',
      'The X-GitHub-Delivery header must contain a valid GUID',
    );
  }

  return result.data;
}

function parseEventName(value: HeaderLookup): string {
  if (!value.found || value.value === undefined || value.value === null) {
    throw new GitHubWebhookError(
      'MISSING_EVENT_NAME',
      'The X-GitHub-Event header is required',
    );
  }

  const result = eventNameSchema.safeParse(value.value);
  if (!result.success) {
    throw new GitHubWebhookError(
      'MALFORMED_EVENT_NAME',
      'The X-GitHub-Event header must contain a valid GitHub event name',
    );
  }

  return result.data;
}

function parseJson(rawBody: Uint8Array): unknown {
  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(rawBody);
  } catch {
    throw new GitHubWebhookError(
      'MALFORMED_JSON',
      'The GitHub webhook body must be valid UTF-8 JSON',
    );
  }

  try {
    const document: unknown = JSON.parse(source);
    return document;
  } catch {
    throw new GitHubWebhookError(
      'MALFORMED_JSON',
      'The GitHub webhook body must be valid UTF-8 JSON',
    );
  }
}

function parsePayload<T>(schema: z.ZodType<T>, payload: unknown): T {
  const result = schema.safeParse(payload);
  if (!result.success) {
    throw new GitHubWebhookError(
      'INVALID_PAYLOAD',
      'The GitHub webhook payload does not match the declared event',
      issuesFromZodError(result.error),
    );
  }

  return result.data;
}

function normalizeRepositoryReference(
  repository: InstallationPayload['repositories'][number],
): GitHubRepositoryReference {
  const separator = repository.full_name.indexOf('/');
  return {
    id: repository.id,
    owner: repository.full_name.slice(0, separator),
    name: repository.name,
    fullName: repository.full_name,
    isPrivate: repository.private,
  };
}

function normalizeRepository(
  repository: PullRequestPayload['repository'],
): GitHubRepository {
  return {
    id: repository.id,
    ownerId: repository.owner.id,
    owner: repository.owner.login,
    name: repository.name,
    fullName: repository.full_name,
    defaultBranch: repository.default_branch,
    isPrivate: repository.private,
    isArchived: repository.archived,
  };
}

function normalizePullRequest(
  pullRequest: PullRequestPayload['pull_request'],
): GitHubPullRequest {
  return {
    id: pullRequest.id,
    number: pullRequest.number,
    title: pullRequest.title,
    body: pullRequest.body,
    state: pullRequest.merged
      ? 'MERGED'
      : pullRequest.state === 'closed'
        ? 'CLOSED'
        : 'OPEN',
    isDraft: pullRequest.draft,
    author: {
      id: pullRequest.user.id,
      login: pullRequest.user.login,
    },
    baseSha: pullRequest.base.sha,
    headSha: pullRequest.head.sha,
    htmlUrl: pullRequest.html_url,
    openedAt: pullRequest.created_at,
    updatedAt: pullRequest.updated_at,
    closedAt: pullRequest.closed_at,
    mergedAt: pullRequest.merged_at,
  };
}

function normalizePullRequestEvent(
  payload: PullRequestPayload,
): GitHubPullRequestWebhookEvent {
  const common = {
    installationId: payload.installation.id,
    repository: normalizeRepository(payload.repository),
    pullRequest: normalizePullRequest(payload.pull_request),
  };

  if (payload.action === 'synchronize') {
    return {
      event: 'pull_request',
      action: 'synchronize',
      previousHeadSha: payload.before,
      ...common,
    };
  }

  return {
    event: 'pull_request',
    action: payload.action,
    previousHeadSha: null,
    ...common,
  };
}

function normalizeReviewState(
  state: PullRequestReviewPayload['review']['state'],
): GitHubPullRequestReviewState {
  switch (state) {
    case 'approved':
      return 'APPROVED';
    case 'changes_requested':
      return 'CHANGES_REQUESTED';
    case 'commented':
      return 'COMMENTED';
    case 'dismissed':
      return 'DISMISSED';
  }
}

function normalizePullRequestReviewEvent(
  payload: PullRequestReviewPayload,
): GitHubPullRequestReviewWebhookEvent {
  return {
    event: 'pull_request_review',
    action: payload.action,
    installationId: payload.installation.id,
    repository: normalizeRepository(payload.repository),
    pullRequest: normalizePullRequest(payload.pull_request),
    review: {
      id: payload.review.id,
      user: {
        id: payload.review.user.id,
        login: payload.review.user.login,
      },
      state: normalizeReviewState(payload.review.state),
      commitSha: payload.review.commit_id,
      submittedAt: payload.review.submitted_at,
    },
  };
}

function normalizeInstallationEvent(
  payload: InstallationPayload,
): GitHubInstallationWebhookEvent {
  return {
    event: 'installation',
    action: payload.action,
    installation: normalizeInstallation(payload.installation),
    repositories: payload.repositories.map(normalizeRepositoryReference),
  };
}

function normalizeInstallation(
  installation: InstallationPayload['installation'],
): GitHubInstallation {
  return {
    id: installation.id,
    account: {
      id: installation.account.id,
      login: installation.account.login,
      type: installation.account.type,
    },
    repositorySelection: installation.repository_selection,
    createdAt: installation.created_at,
    updatedAt: installation.updated_at,
    suspendedAt: installation.suspended_at,
  };
}

function normalizeInstallationRepositoriesEvent(
  payload: InstallationRepositoriesPayload,
): GitHubInstallationRepositoriesWebhookEvent {
  return {
    event: 'installation_repositories',
    action: payload.action,
    installation: normalizeInstallation(payload.installation),
    addedRepositories: payload.repositories_added.map(
      normalizeRepositoryReference,
    ),
    removedRepositories: payload.repositories_removed.map(
      normalizeRepositoryReference,
    ),
  };
}

function ignored(
  deliveryId: string,
  eventName: string,
  action: string | undefined,
  reason: GitHubWebhookIgnoredResult['reason'],
): GitHubWebhookIgnoredResult {
  return {
    disposition: 'ignored',
    deliveryId,
    eventName,
    action: action ?? null,
    reason,
  };
}

function requireAction(action: string | undefined): string {
  if (action === undefined) {
    throw new GitHubWebhookError(
      'INVALID_PAYLOAD',
      'The GitHub webhook payload does not match the declared event',
      [{ path: 'action', message: 'action is required for this event' }],
    );
  }

  return action;
}

export function parseAndVerifyGitHubWebhook({
  rawBody,
  headers,
  secret,
}: GitHubWebhookRequest): GitHubWebhookResult {
  const signature = findHeader(headers, 'x-hub-signature-256');
  verifyGitHubWebhookSignature({
    rawBody,
    secret,
    signature: signature.found ? signature.value : undefined,
  });

  const deliveryId = parseDeliveryId(findHeader(headers, 'x-github-delivery'));
  const eventName = parseEventName(findHeader(headers, 'x-github-event'));
  const document = parseJson(rawBody);
  const envelope = parsePayload(webhookPayloadEnvelopeSchema, document);

  switch (eventName) {
    case 'pull_request': {
      const action = requireAction(envelope.action);
      if (!pullRequestActionSchema.safeParse(action).success) {
        return ignored(deliveryId, eventName, action, 'unsupported_action');
      }

      return {
        disposition: 'process',
        deliveryId,
        webhook: normalizePullRequestEvent(
          parsePayload(pullRequestPayloadSchema, document),
        ),
      };
    }
    case 'pull_request_review': {
      const action = requireAction(envelope.action);
      if (!pullRequestReviewActionSchema.safeParse(action).success) {
        return ignored(deliveryId, eventName, action, 'unsupported_action');
      }

      return {
        disposition: 'process',
        deliveryId,
        webhook: normalizePullRequestReviewEvent(
          parsePayload(pullRequestReviewPayloadSchema, document),
        ),
      };
    }
    case 'installation': {
      const action = requireAction(envelope.action);
      if (!installationActionSchema.safeParse(action).success) {
        return ignored(deliveryId, eventName, action, 'unsupported_action');
      }

      return {
        disposition: 'process',
        deliveryId,
        webhook: normalizeInstallationEvent(
          parsePayload(installationPayloadSchema, document),
        ),
      };
    }
    case 'installation_repositories': {
      const action = requireAction(envelope.action);
      if (!installationRepositoriesActionSchema.safeParse(action).success) {
        return ignored(deliveryId, eventName, action, 'unsupported_action');
      }

      return {
        disposition: 'process',
        deliveryId,
        webhook: normalizeInstallationRepositoriesEvent(
          parsePayload(installationRepositoriesPayloadSchema, document),
        ),
      };
    }
    default:
      return ignored(
        deliveryId,
        eventName,
        envelope.action,
        'unsupported_event',
      );
  }
}
