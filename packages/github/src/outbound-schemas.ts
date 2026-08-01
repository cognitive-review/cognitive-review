import { z } from 'zod';

const githubIdSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER, 'GitHub ID must be a safe integer');

const pullRequestNumberSchema = z.number().int().positive();

const headShaSchema = z
  .string()
  .regex(/^[0-9a-f]{40}$/, 'head SHA must be a full 40-character SHA');

function containsControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit <= 31 || codeUnit === 127) return true;
  }
  return false;
}

const repositoryPathSchema = z
  .string()
  .min(1)
  .max(4_096)
  .superRefine((value, context) => {
    if (
      value.startsWith('/') ||
      value.endsWith('/') ||
      value.includes('\\') ||
      containsControlCharacter(value) ||
      value
        .split('/')
        .some(
          (component) =>
            component === '' || component === '.' || component === '..',
        )
    ) {
      context.addIssue({
        code: 'custom',
        message: 'repository path must be a safe relative Git path',
      });
    }
  });

const repositoryNameSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(
    /^[A-Za-z0-9_.-]+$/,
    'repository name must be a valid GitHub path component',
  );

const githubLoginSchema = z
  .string()
  .min(1)
  .max(39)
  .regex(
    /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/,
    'reviewer login must be a valid GitHub login',
  );

const httpsUrlSchema = z
  .url()
  .max(2_048)
  .superRefine((value, context) => {
    const url = new URL(value);
    const isLoopbackHttp =
      url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !isLoopbackHttp) {
      context.addIssue({
        code: 'custom',
        message:
          'GitHub details URLs must use HTTPS unless they target loopback development',
      });
    }

    if (url.username.length > 0 || url.password.length > 0) {
      context.addIssue({
        code: 'custom',
        message: 'GitHub details URLs must not contain credentials',
      });
    }
  })
  .transform((value) => new URL(value).toString());

export const githubAppCredentialsSchema = z.strictObject({
  appId: githubIdSchema,
  privateKey: z
    .string()
    .min(1, 'GitHub App private key is required')
    .max(100_000, 'GitHub App private key is too large')
    .refine(
      (value) =>
        /^-----BEGIN RSA PRIVATE KEY-----\r?\n[\s\S]+\r?\n-----END RSA PRIVATE KEY-----\r?\n?$/.test(
          value,
        ) ||
        /^-----BEGIN PRIVATE KEY-----\r?\n[\s\S]+\r?\n-----END PRIVATE KEY-----\r?\n?$/.test(
          value,
        ),
      'GitHub App private key must be a PEM-encoded private key',
    ),
});

export const installationIdSchema = githubIdSchema;

export const githubRequestTimeoutOptionsSchema = z.strictObject({
  requestTimeoutMs: z
    .number()
    .int()
    .positive()
    .max(59_000, 'GitHub request timeout must remain below 60 seconds'),
});

export const pullRequestTargetSchema = z.strictObject({
  repositoryId: githubIdSchema,
  owner: githubLoginSchema,
  repository: repositoryNameSchema,
  pullRequestId: githubIdSchema,
  pullRequestNumber: pullRequestNumberSchema,
  headSha: headShaSchema,
});

export const pullRequestAnalysisTargetSchema = pullRequestTargetSchema.extend({
  baseSha: headShaSchema,
});

const boundedByteCountSchema = z
  .number()
  .int()
  .positive()
  .max(100 * 1_024 * 1_024);

export const getPullRequestDiffInputSchema = z.strictObject({
  target: pullRequestAnalysisTargetSchema,
  maxBytes: boundedByteCountSchema,
});

export const listPullRequestFilesInputSchema = z.strictObject({
  target: pullRequestAnalysisTargetSchema,
  maxFiles: z.number().int().positive().max(3_000),
  maxPatchBytes: boundedByteCountSchema,
});

export const loadRepositoryFileInputSchema = z.strictObject({
  target: pullRequestTargetSchema,
  path: repositoryPathSchema,
  maxBytes: boundedByteCountSchema,
  status: z
    .enum([
      'added',
      'changed',
      'copied',
      'modified',
      'removed',
      'renamed',
      'unchanged',
    ])
    .optional(),
});

export const loadCognitiveReviewConfigurationInputSchema = z.strictObject({
  target: pullRequestTargetSchema,
  maxBytes: boundedByteCountSchema,
});

export const repositoryContentResponseSchema = z.object({
  type: z.string().min(1),
  path: repositoryPathSchema,
  sha: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
  encoding: z.string().nullable().optional(),
  content: z.string().nullable().optional(),
  target: z.string().optional(),
  submodule_git_url: z.string().nullable().optional(),
});

export const pullRequestFileResponseSchema = z
  .object({
    sha: headShaSchema.nullable(),
    filename: repositoryPathSchema,
    status: z.enum([
      'added',
      'changed',
      'copied',
      'modified',
      'removed',
      'renamed',
      'unchanged',
    ]),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    changes: z.number().int().nonnegative(),
    previous_filename: repositoryPathSchema.optional(),
    patch: z.string().optional(),
  })
  .superRefine((file, context) => {
    if (file.changes !== file.additions + file.deletions) {
      context.addIssue({
        code: 'custom',
        path: ['changes'],
        message: 'changes must equal additions plus deletions',
      });
    }
    if (
      (file.status === 'renamed') !==
      (file.previous_filename !== undefined)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['previous_filename'],
        message: 'previous filename must be present only for renamed files',
      });
    }
  });

export const pullRequestFilesResponseSchema = z.array(
  pullRequestFileResponseSchema,
);

export const pullRequestIdentityResponseSchema = z.object({
  id: githubIdSchema,
  title: z.string().max(10_000),
  body: z.string().max(1_000_000).nullable(),
  state: z.enum(['open', 'closed']),
  merged: z.boolean(),
  head: z.object({ sha: headShaSchema }),
  base: z.object({ sha: headShaSchema }),
});

export const repositoryIdentityResponseSchema = z.object({
  id: githubIdSchema,
});

export const createCheckRunInputSchema = z.strictObject({
  target: pullRequestTargetSchema,
  detailsUrl: httpsUrlSchema,
});

const passedReviewerSchema = z.strictObject({
  githubUserId: githubIdSchema,
  login: githubLoginSchema,
  bestScore: z.number().int().min(0).max(100),
  attemptCount: z.number().int().positive(),
});

const completedCheckBaseShape = {
  target: pullRequestTargetSchema,
  checkRunId: githubIdSchema,
  detailsUrl: httpsUrlSchema,
};

const reviewCheckBaseShape = {
  ...completedCheckBaseShape,
  questionCount: z.number().int().min(4).max(10),
  passingScore: z.number().int().min(1).max(100),
  passedReviewers: z.array(passedReviewerSchema).max(100),
};

export const updateCheckRunInputSchema = z
  .discriminatedUnion('state', [
    z.strictObject({
      state: z.literal('action_required'),
      ...reviewCheckBaseShape,
    }),
    z.strictObject({
      state: z.literal('success'),
      ...reviewCheckBaseShape,
    }),
    z.strictObject({
      state: z.literal('failure'),
      failure: z.enum(['configuration', 'quiz_generation']),
      ...completedCheckBaseShape,
    }),
    z.strictObject({
      state: z.literal('superseded'),
      ...completedCheckBaseShape,
    }),
    z.strictObject({
      state: z.literal('cancelled'),
      ...completedCheckBaseShape,
    }),
  ])
  .superRefine((input, context) => {
    if (input.state !== 'action_required' && input.state !== 'success') {
      return;
    }

    if (input.state === 'success' && input.passedReviewers.length === 0) {
      context.addIssue({
        code: 'custom',
        path: ['passedReviewers'],
        message: 'a successful check requires at least one passing reviewer',
      });
    }

    input.passedReviewers.forEach((reviewer, index) => {
      if (reviewer.bestScore < input.passingScore) {
        context.addIssue({
          code: 'custom',
          path: ['passedReviewers', index, 'bestScore'],
          message: 'a passing reviewer score must meet the passing score',
        });
      }
    });
  });

const pullRequestCommentReviewerSchema = z.strictObject({
  githubUserId: githubIdSchema,
  login: githubLoginSchema,
  score: z.number().int().min(0).max(100),
  attempt: z.number().int().positive(),
  githubApproval: z.enum(['approved', 'not_approved']),
  result: z.enum(['passed', 'not_passed']),
});

export const upsertCommentInputSchema = z
  .strictObject({
    target: pullRequestTargetSchema,
    storedCommentId: githubIdSchema.nullable(),
    passingScore: z.number().int().min(1).max(100),
    reviewers: z.array(pullRequestCommentReviewerSchema).max(100),
    quizUrl: httpsUrlSchema,
    superseded: z.boolean(),
  })
  .superRefine((input, context) => {
    input.reviewers.forEach((reviewer, index) => {
      const scorePasses = reviewer.score >= input.passingScore;
      if ((reviewer.result === 'passed') !== scorePasses) {
        context.addIssue({
          code: 'custom',
          path: ['reviewers', index, 'result'],
          message: 'reviewer result must match the configured passing score',
        });
      }
    });
  });

export const checkRunResponseSchema = z.object({
  id: githubIdSchema,
  app: z.object({
    id: githubIdSchema,
  }),
  name: z.string(),
  head_sha: z.string(),
  external_id: z.string().max(255).nullable(),
  details_url: z.string().nullable(),
  status: z.enum(['queued', 'in_progress', 'completed']),
  conclusion: z
    .enum([
      'action_required',
      'cancelled',
      'failure',
      'neutral',
      'success',
      'skipped',
      'stale',
      'timed_out',
    ])
    .nullable(),
});

export const checkRunListResponseSchema = z.object({
  total_count: z.number().int().nonnegative(),
  check_runs: z.array(checkRunResponseSchema),
});

export const issueCommentResponseSchema = z.object({
  id: githubIdSchema,
  body: z.string().nullable(),
  issue_url: z.url(),
  performed_via_github_app: z
    .object({
      id: githubIdSchema,
    })
    .nullable(),
});

export const issueCommentListResponseSchema = z.array(
  issueCommentResponseSchema,
);
