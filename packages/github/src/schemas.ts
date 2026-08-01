import { z } from 'zod';

const githubIdSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER, 'GitHub ID must be a safe integer');
const pullRequestNumberSchema = z.number().int().positive();
const shaSchema = z
  .string()
  .regex(/^[0-9a-f]{40}$/, 'commit SHA must be a full 40-character SHA');
const timestampSchema = z.iso.datetime({ offset: true });
const actionNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_]*$/, 'action must be a GitHub action name');

export const deliveryIdSchema = z.uuid();
export const eventNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_]*$/, 'event must be a GitHub event name');

export const webhookPayloadEnvelopeSchema = z.object({
  action: actionNameSchema.optional(),
});

const userSchema = z.object({
  id: githubIdSchema,
  login: z.string().min(1).max(255),
});

const accountSchema = userSchema.extend({
  type: z.enum(['User', 'Organization']),
});

const repositoryReferenceSchema = z
  .object({
    id: githubIdSchema,
    name: z.string().min(1).max(255),
    full_name: z.string().min(3).max(512),
    private: z.boolean(),
  })
  .superRefine((repository, context) => {
    const separator = repository.full_name.indexOf('/');
    const hasOneSeparator =
      separator > 0 && separator === repository.full_name.lastIndexOf('/');
    const nameMatches =
      hasOneSeparator &&
      repository.full_name.slice(separator + 1) === repository.name;

    if (!nameMatches) {
      context.addIssue({
        code: 'custom',
        path: ['full_name'],
        message: 'repository full_name must contain its owner and name',
      });
    }
  });

const repositorySchema = repositoryReferenceSchema
  .and(
    z.object({
      owner: z.object({
        id: githubIdSchema,
        login: z.string().min(1).max(255),
      }),
      default_branch: z.string().min(1).max(255).nullable(),
      archived: z.boolean(),
    }),
  )
  .superRefine((repository, context) => {
    if (
      repository.full_name !== `${repository.owner.login}/${repository.name}`
    ) {
      context.addIssue({
        code: 'custom',
        path: ['full_name'],
        message: 'repository full_name must match its owner and name',
      });
    }
  });

const pullRequestSchema = z
  .object({
    id: githubIdSchema,
    number: pullRequestNumberSchema,
    title: z.string().min(1),
    body: z.string().nullable(),
    state: z.enum(['open', 'closed']),
    draft: z.boolean(),
    merged: z.boolean(),
    user: userSchema,
    base: z.object({ sha: shaSchema }),
    head: z.object({ sha: shaSchema }),
    html_url: z.url(),
    created_at: timestampSchema,
    updated_at: timestampSchema,
    closed_at: timestampSchema.nullable(),
    merged_at: timestampSchema.nullable(),
  })
  .superRefine((pullRequest, context) => {
    if (
      pullRequest.state === 'open' &&
      (pullRequest.merged ||
        pullRequest.closed_at !== null ||
        pullRequest.merged_at !== null)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['state'],
        message: 'an open pull request cannot be closed or merged',
      });
    }

    if (
      pullRequest.state === 'closed' &&
      (pullRequest.closed_at === null ||
        pullRequest.merged !== (pullRequest.merged_at !== null))
    ) {
      context.addIssue({
        code: 'custom',
        path: ['state'],
        message: 'closed and merged fields must describe a consistent state',
      });
    }
  });

export const pullRequestActionSchema = z.enum([
  'opened',
  'reopened',
  'synchronize',
  'ready_for_review',
  'closed',
]);

const pullRequestPayloadShape = {
  number: pullRequestNumberSchema,
  installation: z.object({ id: githubIdSchema }),
  repository: repositorySchema,
  pull_request: pullRequestSchema,
};

export const pullRequestPayloadSchema = z
  .discriminatedUnion('action', [
    z.object({ action: z.literal('opened'), ...pullRequestPayloadShape }),
    z.object({ action: z.literal('reopened'), ...pullRequestPayloadShape }),
    z.object({
      action: z.literal('ready_for_review'),
      ...pullRequestPayloadShape,
    }),
    z.object({ action: z.literal('closed'), ...pullRequestPayloadShape }),
    z.object({
      action: z.literal('synchronize'),
      before: shaSchema,
      after: shaSchema,
      ...pullRequestPayloadShape,
    }),
  ])
  .superRefine((payload, context) => {
    if (payload.number !== payload.pull_request.number) {
      context.addIssue({
        code: 'custom',
        path: ['number'],
        message: 'pull request numbers in the payload must match',
      });
    }

    const pullRequest = payload.pull_request;
    if (payload.action === 'closed') {
      if (pullRequest.state !== 'closed') {
        context.addIssue({
          code: 'custom',
          path: ['pull_request', 'state'],
          message: 'a closed action requires a closed pull request',
        });
      }
    } else if (pullRequest.state !== 'open') {
      context.addIssue({
        code: 'custom',
        path: ['pull_request', 'state'],
        message: 'an active action requires an open, unmerged pull request',
      });
    }

    if (payload.action === 'ready_for_review' && pullRequest.draft) {
      context.addIssue({
        code: 'custom',
        path: ['pull_request', 'draft'],
        message: 'ready_for_review requires draft to be false',
      });
    }

    if (
      payload.action === 'synchronize' &&
      payload.after !== pullRequest.head.sha
    ) {
      context.addIssue({
        code: 'custom',
        path: ['after'],
        message: 'synchronize after must match pull_request.head.sha',
      });
    }
  });

export const pullRequestReviewActionSchema = z.enum(['submitted', 'dismissed']);

const reviewStateSchema = z.enum([
  'approved',
  'changes_requested',
  'commented',
  'dismissed',
]);

export const pullRequestReviewPayloadSchema = z
  .object({
    action: pullRequestReviewActionSchema,
    installation: z.object({ id: githubIdSchema }),
    repository: repositorySchema,
    pull_request: pullRequestSchema,
    review: z.object({
      id: githubIdSchema,
      user: userSchema,
      state: reviewStateSchema,
      commit_id: shaSchema,
      submitted_at: timestampSchema,
    }),
  })
  .superRefine((payload, context) => {
    const isDismissed = payload.review.state === 'dismissed';
    if (
      (payload.action === 'dismissed' && !isDismissed) ||
      (payload.action === 'submitted' && isDismissed)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['review', 'state'],
        message: 'review state must match the webhook action',
      });
    }
  });

export const installationActionSchema = z.enum([
  'created',
  'deleted',
  'suspend',
  'unsuspend',
  'new_permissions_accepted',
]);

const installationSchema = z.object({
  id: githubIdSchema,
  account: accountSchema,
  repository_selection: z.enum(['all', 'selected']),
  created_at: timestampSchema,
  updated_at: timestampSchema,
  suspended_at: timestampSchema.nullable(),
});

export const installationPayloadSchema = z
  .object({
    action: installationActionSchema,
    installation: installationSchema,
    repositories: z.array(repositoryReferenceSchema).optional().default([]),
  })
  .superRefine((payload, context) => {
    if (
      payload.action === 'suspend' &&
      payload.installation.suspended_at === null
    ) {
      context.addIssue({
        code: 'custom',
        path: ['installation', 'suspended_at'],
        message: 'a suspended installation requires suspended_at',
      });
    }

    if (
      (payload.action === 'created' || payload.action === 'unsuspend') &&
      payload.installation.suspended_at !== null
    ) {
      context.addIssue({
        code: 'custom',
        path: ['installation', 'suspended_at'],
        message: 'an active installation cannot have suspended_at',
      });
    }
  });

export const installationRepositoriesActionSchema = z.enum([
  'added',
  'removed',
]);

export const installationRepositoriesPayloadSchema = z
  .object({
    action: installationRepositoriesActionSchema,
    installation: installationSchema,
    repository_selection: z.enum(['all', 'selected']),
    repositories_added: z.array(repositoryReferenceSchema),
    repositories_removed: z.array(repositoryReferenceSchema),
  })
  .superRefine((payload, context) => {
    if (
      payload.repository_selection !== payload.installation.repository_selection
    ) {
      context.addIssue({
        code: 'custom',
        path: ['repository_selection'],
        message: 'repository selection must match the installation',
      });
    }
  });

export type PullRequestPayload = z.infer<typeof pullRequestPayloadSchema>;
export type PullRequestReviewPayload = z.infer<
  typeof pullRequestReviewPayloadSchema
>;
export type InstallationPayload = z.infer<typeof installationPayloadSchema>;
export type InstallationRepositoriesPayload = z.infer<
  typeof installationRepositoriesPayloadSchema
>;
