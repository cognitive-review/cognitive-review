import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

import {
  backgroundJobStatusEnum,
  backgroundJobTypeEnum,
  githubCheckConclusionEnum,
  githubCheckRunDeliveryStatusEnum,
  githubCheckStatusEnum,
  githubInstallationStatusEnum,
  pullRequestStateEnum,
  questionTypeEnum,
  quizAttemptStatusEnum,
  quizStatusEnum,
  webhookDeliveryStatusEnum,
} from './enums.js';
import type {
  BackgroundJobPayload,
  GithubCheckRunDeliveryPayload,
  QuestionOption,
  SourceEvidence,
} from './types.js';

const timestampColumn = (name: string) =>
  timestamp(name, { mode: 'date', withTimezone: true });

const githubId = (name: string) => bigint(name, { mode: 'bigint' });

export const users = pgTable(
  'users',
  {
    githubUserId: githubId('github_user_id').primaryKey(),
    githubLogin: varchar('github_login', { length: 255 }).notNull(),
    avatarUrl: text('avatar_url'),
    firstSignedInAt: timestampColumn('first_signed_in_at')
      .defaultNow()
      .notNull(),
    lastSignedInAt: timestampColumn('last_signed_in_at').defaultNow().notNull(),
    createdAt: timestampColumn('created_at').defaultNow().notNull(),
    updatedAt: timestampColumn('updated_at').defaultNow().notNull(),
  },
  (table) => [
    index('users_github_login_idx').on(table.githubLogin),
    index('users_last_signed_in_at_idx').on(table.lastSignedInAt),
  ],
);

export const githubInstallations = pgTable(
  'github_installations',
  {
    githubInstallationId: githubId('github_installation_id').primaryKey(),
    githubAccountId: githubId('github_account_id').notNull(),
    accountLogin: varchar('account_login', { length: 255 }).notNull(),
    accountType: varchar('account_type', { length: 32 }).notNull(),
    status: githubInstallationStatusEnum('status').default('ACTIVE').notNull(),
    installedAt: timestampColumn('installed_at').defaultNow().notNull(),
    suspendedAt: timestampColumn('suspended_at'),
    deletedAt: timestampColumn('deleted_at'),
    githubUpdatedAt: timestampColumn('github_updated_at'),
    createdAt: timestampColumn('created_at').defaultNow().notNull(),
    updatedAt: timestampColumn('updated_at').defaultNow().notNull(),
  },
  (table) => [
    index('github_installations_account_idx').on(
      table.githubAccountId,
      table.accountLogin,
    ),
    index('github_installations_status_idx').on(table.status),
  ],
);

export const repositories = pgTable(
  'repositories',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    githubInstallationId: githubId('github_installation_id')
      .notNull()
      .references(() => githubInstallations.githubInstallationId, {
        onDelete: 'restrict',
        onUpdate: 'cascade',
      }),
    githubRepositoryId: githubId('github_repository_id').notNull(),
    owner: varchar('owner', { length: 255 }).notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    fullName: varchar('full_name', { length: 512 }).notNull(),
    defaultBranch: varchar('default_branch', { length: 255 }),
    isPrivate: boolean('is_private').default(false).notNull(),
    isArchived: boolean('is_archived').default(false).notNull(),
    accessRevokedAt: timestampColumn('access_revoked_at'),
    accessUpdatedAt: timestampColumn('access_updated_at'),
    createdAt: timestampColumn('created_at').defaultNow().notNull(),
    updatedAt: timestampColumn('updated_at').defaultNow().notNull(),
  },
  (table) => [
    unique('repositories_github_repository_id_unique').on(
      table.githubRepositoryId,
    ),
    index('repositories_installation_idx').on(table.githubInstallationId),
    index('repositories_installation_access_idx').on(
      table.githubInstallationId,
      table.accessRevokedAt,
    ),
    index('repositories_owner_name_idx').on(table.owner, table.name),
  ],
);

export const pullRequests = pgTable(
  'pull_requests',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    repositoryId: uuid('repository_id')
      .notNull()
      .references(() => repositories.id, { onDelete: 'cascade' }),
    githubPullRequestId: githubId('github_pull_request_id').notNull(),
    number: integer('number').notNull(),
    title: text('title').notNull(),
    body: text('body'),
    state: pullRequestStateEnum('state').default('OPEN').notNull(),
    isDraft: boolean('is_draft').default(false).notNull(),
    authorGithubUserId: githubId('author_github_user_id').notNull(),
    baseSha: varchar('base_sha', { length: 64 }).notNull(),
    headSha: varchar('head_sha', { length: 64 }).notNull(),
    htmlUrl: text('html_url').notNull(),
    openedAt: timestampColumn('opened_at').notNull(),
    closedAt: timestampColumn('closed_at'),
    mergedAt: timestampColumn('merged_at'),
    githubUpdatedAt: timestampColumn('github_updated_at'),
    createdAt: timestampColumn('created_at').defaultNow().notNull(),
    updatedAt: timestampColumn('updated_at').defaultNow().notNull(),
  },
  (table) => [
    unique('pull_requests_repository_number_unique').on(
      table.repositoryId,
      table.number,
    ),
    unique('pull_requests_github_id_unique').on(table.githubPullRequestId),
    index('pull_requests_repository_state_idx').on(
      table.repositoryId,
      table.state,
      table.updatedAt,
    ),
    index('pull_requests_repository_head_sha_idx').on(
      table.repositoryId,
      table.headSha,
    ),
    check('pull_requests_number_positive', sql`${table.number} > 0`),
  ],
);

export const openrouterCredentials = pgTable(
  'openrouter_credentials',
  {
    githubInstallationId: githubId('github_installation_id')
      .primaryKey()
      .references(() => githubInstallations.githubInstallationId, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    encryptedApiKey: text('encrypted_api_key').notNull(),
    encryptionIv: varchar('encryption_iv', { length: 64 }).notNull(),
    encryptionAuthTag: varchar('encryption_auth_tag', { length: 64 }).notNull(),
    encryptionKeyVersion: smallint('encryption_key_version')
      .default(1)
      .notNull(),
    keyLastFour: varchar('key_last_four', { length: 4 }).notNull(),
    createdAt: timestampColumn('created_at').defaultNow().notNull(),
    updatedAt: timestampColumn('updated_at').defaultNow().notNull(),
  },
  (table) => [
    check(
      'openrouter_credentials_last_four_length',
      sql`char_length(${table.keyLastFour}) = 4`,
    ),
    check(
      'openrouter_credentials_key_version_positive',
      sql`${table.encryptionKeyVersion} > 0`,
    ),
  ],
);

export const quizzes = pgTable(
  'quizzes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    publicId: uuid('public_id').defaultRandom().notNull(),
    repositoryId: uuid('repository_id').notNull(),
    pullRequestNumber: integer('pull_request_number').notNull(),
    baseSha: varchar('base_sha', { length: 64 }).notNull(),
    headSha: varchar('head_sha', { length: 64 }).notNull(),
    status: quizStatusEnum('status').default('PENDING').notNull(),
    passingScore: smallint('passing_score').notNull(),
    questionCount: smallint('question_count').notNull(),
    model: varchar('model', { length: 255 }).notNull(),
    failureCode: varchar('failure_code', { length: 64 }),
    failureMessage: text('failure_message'),
    readyAt: timestampColumn('ready_at'),
    supersededAt: timestampColumn('superseded_at'),
    createdAt: timestampColumn('created_at').defaultNow().notNull(),
    updatedAt: timestampColumn('updated_at').defaultNow().notNull(),
  },
  (table) => [
    unique('quizzes_public_id_unique').on(table.publicId),
    unique('quizzes_repository_pr_head_unique').on(
      table.repositoryId,
      table.pullRequestNumber,
      table.headSha,
    ),
    unique('quizzes_id_head_sha_unique').on(table.id, table.headSha),
    unique('quizzes_id_job_context_unique').on(
      table.id,
      table.repositoryId,
      table.pullRequestNumber,
      table.headSha,
    ),
    foreignKey({
      name: 'quizzes_pull_request_fk',
      columns: [table.repositoryId, table.pullRequestNumber],
      foreignColumns: [pullRequests.repositoryId, pullRequests.number],
    }).onDelete('cascade'),
    index('quizzes_repository_pr_created_idx').on(
      table.repositoryId,
      table.pullRequestNumber,
      table.createdAt,
    ),
    index('quizzes_status_idx').on(table.status, table.updatedAt),
    check(
      'quizzes_passing_score_range',
      sql`${table.passingScore} between 1 and 100`,
    ),
    check(
      'quizzes_question_count_range',
      sql`${table.questionCount} between 4 and 10`,
    ),
  ],
);

export const questions = pgTable(
  'questions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    quizId: uuid('quiz_id')
      .notNull()
      .references(() => quizzes.id, { onDelete: 'cascade' }),
    position: smallint('position').notNull(),
    type: questionTypeEnum('type').notNull(),
    prompt: text('prompt').notNull(),
    codeSnippet: text('code_snippet'),
    options: jsonb('options').$type<QuestionOption[]>(),
    correctOptionId: varchar('correct_option_id', { length: 64 }),
    expectedConcepts: text('expected_concepts').array().default([]).notNull(),
    forbiddenClaims: text('forbidden_claims').array().default([]).notNull(),
    gradingRubric: text('grading_rubric'),
    explanation: text('explanation'),
    concepts: text('concepts').array().default([]).notNull(),
    sourceEvidence: jsonb('source_evidence')
      .$type<SourceEvidence[]>()
      .default([])
      .notNull(),
    createdAt: timestampColumn('created_at').defaultNow().notNull(),
  },
  (table) => [
    unique('questions_quiz_position_unique').on(table.quizId, table.position),
    unique('questions_id_quiz_id_unique').on(table.id, table.quizId),
    index('questions_quiz_idx').on(table.quizId),
    index('questions_concepts_gin_idx').using('gin', table.concepts),
    check('questions_position_positive', sql`${table.position} > 0`),
    check(
      'questions_content_matches_type',
      sql`(
        (${table.type} = 'single_choice' and ${table.options} is not null and jsonb_array_length(${table.options}) = 4 and ${table.correctOptionId} is not null)
        or
        (${table.type} in ('completion', 'short_answer') and ${table.options} is null and ${table.correctOptionId} is null and cardinality(${table.expectedConcepts}) > 0)
      )`,
    ),
    check('questions_have_concepts', sql`cardinality(${table.concepts}) > 0`),
  ],
);

export const quizAttempts = pgTable(
  'quiz_attempts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    quizId: uuid('quiz_id').notNull(),
    githubUserId: githubId('github_user_id')
      .notNull()
      .references(() => users.githubUserId, {
        onDelete: 'restrict',
        onUpdate: 'cascade',
      }),
    attemptNumber: integer('attempt_number').notNull(),
    headSha: varchar('head_sha', { length: 64 }).notNull(),
    status: quizAttemptStatusEnum('status').default('IN_PROGRESS').notNull(),
    score: smallint('score'),
    passed: boolean('passed'),
    startedAt: timestampColumn('started_at').defaultNow().notNull(),
    submittedAt: timestampColumn('submitted_at'),
    completedAt: timestampColumn('completed_at'),
    createdAt: timestampColumn('created_at').defaultNow().notNull(),
    updatedAt: timestampColumn('updated_at').defaultNow().notNull(),
  },
  (table) => [
    unique('quiz_attempts_quiz_user_number_unique').on(
      table.quizId,
      table.githubUserId,
      table.attemptNumber,
    ),
    unique('quiz_attempts_id_quiz_id_unique').on(table.id, table.quizId),
    foreignKey({
      name: 'quiz_attempts_quiz_head_fk',
      columns: [table.quizId, table.headSha],
      foreignColumns: [quizzes.id, quizzes.headSha],
    }).onDelete('cascade'),
    index('quiz_attempts_quiz_result_idx').on(
      table.quizId,
      table.passed,
      table.score,
    ),
    index('quiz_attempts_user_completed_idx').on(
      table.githubUserId,
      table.completedAt,
    ),
    check('quiz_attempts_number_positive', sql`${table.attemptNumber} > 0`),
    check(
      'quiz_attempts_score_range',
      sql`${table.score} is null or ${table.score} between 0 and 100`,
    ),
    check(
      'quiz_attempts_completed_result',
      sql`(${table.status} <> 'COMPLETED') or (${table.score} is not null and ${table.passed} is not null and ${table.completedAt} is not null)`,
    ),
  ],
);

export const answers = pgTable(
  'answers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    quizId: uuid('quiz_id')
      .notNull()
      .references(() => quizzes.id, { onDelete: 'cascade' }),
    quizAttemptId: uuid('quiz_attempt_id').notNull(),
    questionId: uuid('question_id').notNull(),
    selectedOptionId: varchar('selected_option_id', { length: 64 }),
    responseText: text('response_text'),
    score: numeric('score', { mode: 'number', precision: 5, scale: 4 }),
    isCorrect: boolean('is_correct'),
    demonstratedConcepts: text('demonstrated_concepts')
      .array()
      .default([])
      .notNull(),
    missingConcepts: text('missing_concepts').array().default([]).notNull(),
    contradictions: text('contradictions').array().default([]).notNull(),
    feedback: text('feedback'),
    createdAt: timestampColumn('created_at').defaultNow().notNull(),
    gradedAt: timestampColumn('graded_at'),
  },
  (table) => [
    unique('answers_attempt_question_unique').on(
      table.quizAttemptId,
      table.questionId,
    ),
    foreignKey({
      name: 'answers_attempt_quiz_fk',
      columns: [table.quizAttemptId, table.quizId],
      foreignColumns: [quizAttempts.id, quizAttempts.quizId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'answers_question_quiz_fk',
      columns: [table.questionId, table.quizId],
      foreignColumns: [questions.id, questions.quizId],
    }).onDelete('cascade'),
    index('answers_attempt_idx').on(table.quizAttemptId),
    index('answers_question_idx').on(table.questionId),
    check(
      'answers_exactly_one_response',
      sql`num_nonnulls(${table.selectedOptionId}, ${table.responseText}) = 1`,
    ),
    check(
      'answers_score_range',
      sql`${table.score} is null or ${table.score} between 0 and 1`,
    ),
  ],
);

export const comprehensionEvidence = pgTable(
  'comprehension_evidence',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    githubUserId: githubId('github_user_id')
      .notNull()
      .references(() => users.githubUserId, {
        onDelete: 'restrict',
        onUpdate: 'cascade',
      }),
    repositoryId: uuid('repository_id').notNull(),
    pullRequestNumber: integer('pull_request_number').notNull(),
    questionId: uuid('question_id')
      .notNull()
      .references(() => questions.id, { onDelete: 'restrict' }),
    answerId: uuid('answer_id')
      .notNull()
      .references(() => answers.id, { onDelete: 'restrict' }),
    concept: varchar('concept', { length: 255 }).notNull(),
    headSha: varchar('head_sha', { length: 64 }).notNull(),
    score: numeric('score', {
      mode: 'number',
      precision: 5,
      scale: 4,
    }).notNull(),
    createdAt: timestampColumn('created_at').defaultNow().notNull(),
  },
  (table) => [
    unique('comprehension_evidence_answer_concept_unique').on(
      table.answerId,
      table.concept,
    ),
    foreignKey({
      name: 'comprehension_evidence_pull_request_fk',
      columns: [table.repositoryId, table.pullRequestNumber],
      foreignColumns: [pullRequests.repositoryId, pullRequests.number],
    }).onDelete('restrict'),
    index('comprehension_evidence_repository_concept_idx').on(
      table.repositoryId,
      table.concept,
      table.createdAt,
    ),
    index('comprehension_evidence_user_concept_idx').on(
      table.githubUserId,
      table.concept,
      table.createdAt,
    ),
    check(
      'comprehension_evidence_score_range',
      sql`${table.score} between 0 and 1`,
    ),
  ],
);

export const githubCheckRuns = pgTable(
  'github_check_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    githubCheckRunId: githubId('github_check_run_id'),
    externalId: varchar('external_id', { length: 255 }).notNull(),
    repositoryId: uuid('repository_id').notNull(),
    pullRequestNumber: integer('pull_request_number').notNull(),
    quizId: uuid('quiz_id').references(() => quizzes.id, {
      onDelete: 'set null',
    }),
    headSha: varchar('head_sha', { length: 64 }).notNull(),
    name: varchar('name', { length: 255 })
      .default('Cognitive Review')
      .notNull(),
    status: githubCheckStatusEnum('status').notNull(),
    conclusion: githubCheckConclusionEnum('conclusion'),
    detailsUrl: text('details_url'),
    title: text('title').notNull(),
    summary: text('summary'),
    startedAt: timestampColumn('started_at'),
    completedAt: timestampColumn('completed_at'),
    claimGeneration: integer('claim_generation').default(0).notNull(),
    leaseOwner: varchar('lease_owner', { length: 255 }),
    leaseExpiresAt: timestampColumn('lease_expires_at'),
    creationAttemptCount: integer('creation_attempt_count')
      .default(0)
      .notNull(),
    maxAttempts: integer('max_attempts').default(5).notNull(),
    nextAttemptAt: timestampColumn('next_attempt_at').defaultNow().notNull(),
    lastErrorCode: varchar('last_error_code', { length: 64 }),
    abandonedAt: timestampColumn('abandoned_at'),
    createdAt: timestampColumn('created_at').defaultNow().notNull(),
    updatedAt: timestampColumn('updated_at').defaultNow().notNull(),
  },
  (table) => [
    unique('github_check_runs_github_id_unique').on(table.githubCheckRunId),
    unique('github_check_runs_external_id_unique').on(table.externalId),
    unique('github_check_runs_intent_unique').on(
      table.repositoryId,
      table.pullRequestNumber,
      table.headSha,
    ),
    unique('github_check_runs_id_context_unique').on(
      table.id,
      table.repositoryId,
      table.pullRequestNumber,
      table.headSha,
    ),
    foreignKey({
      name: 'github_check_runs_pull_request_fk',
      columns: [table.repositoryId, table.pullRequestNumber],
      foreignColumns: [pullRequests.repositoryId, pullRequests.number],
    }).onDelete('cascade'),
    index('github_check_runs_pr_head_idx').on(
      table.repositoryId,
      table.pullRequestNumber,
      table.headSha,
    ),
    index('github_check_runs_status_idx').on(table.status, table.updatedAt),
    index('github_check_runs_unfulfilled_lease_idx')
      .on(table.leaseExpiresAt, table.createdAt)
      .where(sql`${table.githubCheckRunId} is null`),
    index('github_check_runs_creation_poll_idx')
      .on(table.nextAttemptAt, table.leaseExpiresAt, table.createdAt)
      .where(
        sql`${table.githubCheckRunId} is null and ${table.abandonedAt} is null`,
      ),
    check(
      'github_check_runs_completion_state',
      sql`(
        (${table.status} = 'completed' and ${table.conclusion} is not null and ${table.completedAt} is not null)
        or
        (${table.status} <> 'completed' and ${table.conclusion} is null and ${table.completedAt} is null)
      )`,
    ),
    check(
      'github_check_runs_claim_generation_nonnegative',
      sql`${table.claimGeneration} >= 0`,
    ),
    check(
      'github_check_runs_creation_attempt_count_nonnegative',
      sql`${table.creationAttemptCount} >= 0`,
    ),
    check(
      'github_check_runs_max_attempts_positive',
      sql`${table.maxAttempts} > 0`,
    ),
    check(
      'github_check_runs_creation_attempts_within_limit',
      sql`${table.creationAttemptCount} <= ${table.maxAttempts}`,
    ),
    check(
      'github_check_runs_last_error_code_safe',
      sql`${table.lastErrorCode} is null or ${table.lastErrorCode} ~ '^[A-Z][A-Z0-9_]{0,63}$'`,
    ),
    check(
      'github_check_runs_lease_pair',
      sql`(${table.leaseOwner} is null) = (${table.leaseExpiresAt} is null)`,
    ),
    check(
      'github_check_runs_unfulfilled_state',
      sql`${table.githubCheckRunId} is not null or (
        ${table.status} = 'queued'
        and ${table.conclusion} is null
        and ${table.startedAt} is null
        and ${table.completedAt} is null
      )`,
    ),
    check(
      'github_check_runs_fulfilled_unleased',
      sql`${table.githubCheckRunId} is null or (
        ${table.leaseOwner} is null and ${table.leaseExpiresAt} is null
      )`,
    ),
    check(
      'github_check_runs_abandoned_unfulfilled',
      sql`${table.abandonedAt} is null or (
        ${table.githubCheckRunId} is null
        and ${table.leaseOwner} is null
        and ${table.leaseExpiresAt} is null
      )`,
    ),
    check(
      'github_check_runs_abandoned_error_code',
      sql`${table.abandonedAt} is null or ${table.lastErrorCode} is not null`,
    ),
  ],
);

export const githubComments = pgTable(
  'github_comments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    githubCommentId: githubId('github_comment_id').notNull(),
    repositoryId: uuid('repository_id').notNull(),
    pullRequestNumber: integer('pull_request_number').notNull(),
    lastBodyHash: varchar('last_body_hash', { length: 64 }),
    createdAt: timestampColumn('created_at').defaultNow().notNull(),
    updatedAt: timestampColumn('updated_at').defaultNow().notNull(),
  },
  (table) => [
    unique('github_comments_github_id_unique').on(table.githubCommentId),
    unique('github_comments_repository_pr_unique').on(
      table.repositoryId,
      table.pullRequestNumber,
    ),
    foreignKey({
      name: 'github_comments_pull_request_fk',
      columns: [table.repositoryId, table.pullRequestNumber],
      foreignColumns: [pullRequests.repositoryId, pullRequests.number],
    }).onDelete('cascade'),
  ],
);

export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    githubDeliveryId: varchar('github_delivery_id', { length: 64 }).notNull(),
    event: varchar('event', { length: 64 }).notNull(),
    action: varchar('action', { length: 64 }),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    status: webhookDeliveryStatusEnum('status').default('RECEIVED').notNull(),
    attemptCount: integer('attempt_count').default(0).notNull(),
    lastError: text('last_error'),
    receivedAt: timestampColumn('received_at').defaultNow().notNull(),
    processedAt: timestampColumn('processed_at'),
    updatedAt: timestampColumn('updated_at').defaultNow().notNull(),
  },
  (table) => [
    unique('webhook_deliveries_github_delivery_id_unique').on(
      table.githubDeliveryId,
    ),
    index('webhook_deliveries_status_received_idx').on(
      table.status,
      table.receivedAt,
    ),
    check(
      'webhook_deliveries_attempt_count_nonnegative',
      sql`${table.attemptCount} >= 0`,
    ),
  ],
);

export const backgroundJobs = pgTable(
  'background_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    type: backgroundJobTypeEnum('type').notNull(),
    status: backgroundJobStatusEnum('status').default('PENDING').notNull(),
    repositoryId: uuid('repository_id').notNull(),
    pullRequestNumber: integer('pull_request_number').notNull(),
    headSha: varchar('head_sha', { length: 64 }).notNull(),
    quizId: uuid('quiz_id').references(() => quizzes.id, {
      onDelete: 'set null',
    }),
    webhookDeliveryId: uuid('webhook_delivery_id').references(
      () => webhookDeliveries.id,
      {
        onDelete: 'set null',
      },
    ),
    payload: jsonb('payload').$type<BackgroundJobPayload>().notNull(),
    attemptCount: integer('attempt_count').default(0).notNull(),
    maxAttempts: integer('max_attempts').default(5).notNull(),
    availableAt: timestampColumn('available_at').defaultNow().notNull(),
    lockedAt: timestampColumn('locked_at'),
    lockedBy: varchar('locked_by', { length: 255 }),
    leaseExpiresAt: timestampColumn('lease_expires_at'),
    claimGeneration: integer('claim_generation').default(0).notNull(),
    startedAt: timestampColumn('started_at'),
    completedAt: timestampColumn('completed_at'),
    lastError: text('last_error'),
    lastErrorCode: varchar('last_error_code', { length: 64 }),
    supersededByJobId: uuid('superseded_by_job_id'),
    createdAt: timestampColumn('created_at').defaultNow().notNull(),
    updatedAt: timestampColumn('updated_at').defaultNow().notNull(),
  },
  (table) => [
    unique('background_jobs_type_pr_head_unique').on(
      table.type,
      table.repositoryId,
      table.pullRequestNumber,
      table.headSha,
    ),
    foreignKey({
      name: 'background_jobs_pull_request_fk',
      columns: [table.repositoryId, table.pullRequestNumber],
      foreignColumns: [pullRequests.repositoryId, pullRequests.number],
    }).onDelete('cascade'),
    foreignKey({
      name: 'background_jobs_quiz_context_fk',
      columns: [
        table.quizId,
        table.repositoryId,
        table.pullRequestNumber,
        table.headSha,
      ],
      foreignColumns: [
        quizzes.id,
        quizzes.repositoryId,
        quizzes.pullRequestNumber,
        quizzes.headSha,
      ],
    }),
    foreignKey({
      name: 'background_jobs_superseded_by_fk',
      columns: [table.supersededByJobId],
      foreignColumns: [table.id],
    }).onDelete('set null'),
    index('background_jobs_poll_idx')
      .on(table.status, table.availableAt, table.createdAt)
      .where(sql`${table.status} in ('PENDING', 'FAILED')`),
    index('background_jobs_dispatch_poll_idx')
      .on(table.availableAt, table.leaseExpiresAt, table.createdAt)
      .where(
        sql`${table.type} = 'GENERATE_QUIZ'
          and ${table.status} in ('PENDING', 'RUNNING', 'FAILED')
          and ${table.completedAt} is null`,
      ),
    index('background_jobs_pull_request_idx').on(
      table.repositoryId,
      table.pullRequestNumber,
      table.createdAt,
    ),
    check(
      'background_jobs_attempt_count_nonnegative',
      sql`${table.attemptCount} >= 0`,
    ),
    check(
      'background_jobs_max_attempts_positive',
      sql`${table.maxAttempts} > 0`,
    ),
    check(
      'background_jobs_attempts_within_limit',
      sql`${table.attemptCount} <= ${table.maxAttempts}`,
    ),
    check(
      'background_jobs_lock_pair',
      sql`(${table.lockedAt} is null) = (${table.lockedBy} is null)`,
    ),
    check(
      'background_jobs_lease_pair',
      sql`(${table.lockedBy} is null) = (${table.leaseExpiresAt} is null)`,
    ),
    check(
      'background_jobs_claim_generation_nonnegative',
      sql`${table.claimGeneration} >= 0`,
    ),
    check(
      'background_jobs_last_error_code_safe',
      sql`${table.lastErrorCode} is null or ${table.lastErrorCode} ~ '^[A-Z][A-Z0-9_]{0,63}$'`,
    ),
    check('background_jobs_last_error_empty', sql`${table.lastError} is null`),
    check(
      'background_jobs_running_lease',
      sql`(${table.status} = 'RUNNING') = (${table.leaseExpiresAt} is not null)`,
    ),
    check(
      'background_jobs_completion_state',
      sql`(
        ${table.status} in ('PENDING', 'RUNNING')
        and ${table.completedAt} is null
      ) or (
        ${table.status} in ('COMPLETED', 'SUPERSEDED')
        and ${table.completedAt} is not null
      ) or ${table.status} = 'FAILED'`,
    ),
    check(
      'background_jobs_exhausted_terminal',
      sql`${table.attemptCount} < ${table.maxAttempts}
        or ${table.status} = 'RUNNING'
        or ${table.completedAt} is not null`,
    ),
    check(
      'background_jobs_completed_has_quiz',
      sql`${table.status} <> 'COMPLETED' or ${table.quizId} is not null`,
    ),
  ],
);

export const githubCheckRunDeliveries = pgTable(
  'github_check_run_deliveries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    idempotencyKey: varchar('idempotency_key', { length: 512 }).notNull(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => backgroundJobs.id, { onDelete: 'restrict' }),
    checkRunId: uuid('check_run_id').notNull(),
    repositoryId: uuid('repository_id').notNull(),
    pullRequestNumber: integer('pull_request_number').notNull(),
    headSha: varchar('head_sha', { length: 64 }).notNull(),
    quizId: uuid('quiz_id'),
    payload: jsonb('payload').$type<GithubCheckRunDeliveryPayload>().notNull(),
    status: githubCheckRunDeliveryStatusEnum('status')
      .default('PENDING')
      .notNull(),
    attemptCount: integer('attempt_count').default(0).notNull(),
    maxAttempts: integer('max_attempts').default(5).notNull(),
    availableAt: timestampColumn('available_at').defaultNow().notNull(),
    lockedAt: timestampColumn('locked_at'),
    leaseOwner: varchar('lease_owner', { length: 255 }),
    leaseExpiresAt: timestampColumn('lease_expires_at'),
    claimGeneration: integer('claim_generation').default(0).notNull(),
    lastErrorCode: varchar('last_error_code', { length: 64 }),
    providerDeliveredAt: timestampColumn('provider_delivered_at'),
    completedAt: timestampColumn('completed_at'),
    createdAt: timestampColumn('created_at').defaultNow().notNull(),
    updatedAt: timestampColumn('updated_at').defaultNow().notNull(),
  },
  (table) => [
    unique('github_check_run_deliveries_idempotency_unique').on(
      table.idempotencyKey,
    ),
    unique('github_check_run_deliveries_job_unique').on(table.jobId),
    foreignKey({
      name: 'github_check_run_deliveries_check_context_fk',
      columns: [
        table.checkRunId,
        table.repositoryId,
        table.pullRequestNumber,
        table.headSha,
      ],
      foreignColumns: [
        githubCheckRuns.id,
        githubCheckRuns.repositoryId,
        githubCheckRuns.pullRequestNumber,
        githubCheckRuns.headSha,
      ],
    }).onDelete('cascade'),
    foreignKey({
      name: 'github_check_run_deliveries_quiz_context_fk',
      columns: [
        table.quizId,
        table.repositoryId,
        table.pullRequestNumber,
        table.headSha,
      ],
      foreignColumns: [
        quizzes.id,
        quizzes.repositoryId,
        quizzes.pullRequestNumber,
        quizzes.headSha,
      ],
    }).onDelete('restrict'),
    index('github_check_run_deliveries_poll_idx').on(
      table.status,
      table.availableAt,
      table.leaseExpiresAt,
      table.createdAt,
    ),
    index('github_check_run_deliveries_check_idx').on(table.checkRunId),
    check(
      'github_check_run_deliveries_attempt_count_nonnegative',
      sql`${table.attemptCount} >= 0`,
    ),
    check(
      'github_check_run_deliveries_max_attempts_positive',
      sql`${table.maxAttempts} > 0`,
    ),
    check(
      'github_check_run_deliveries_attempts_within_limit',
      sql`${table.attemptCount} <= ${table.maxAttempts}`,
    ),
    check(
      'github_check_run_deliveries_claim_generation_nonnegative',
      sql`${table.claimGeneration} >= 0`,
    ),
    check(
      'github_check_run_deliveries_last_error_code_safe',
      sql`${table.lastErrorCode} is null or ${table.lastErrorCode} ~ '^[A-Z][A-Z0-9_]{0,63}$'`,
    ),
    check(
      'github_check_run_deliveries_lock_set',
      sql`(${table.lockedAt} is null) = (${table.leaseOwner} is null)
        and (${table.leaseOwner} is null) = (${table.leaseExpiresAt} is null)`,
    ),
    check(
      'github_check_run_deliveries_running_lease',
      sql`(${table.status} = 'RUNNING') = (${table.leaseExpiresAt} is not null)`,
    ),
    check(
      'github_check_run_deliveries_completion_state',
      sql`(
        ${table.status} in ('PENDING', 'RUNNING')
        and ${table.completedAt} is null
      ) or (
        ${table.status} in ('COMPLETED', 'SUPERSEDED')
        and ${table.completedAt} is not null
      ) or ${table.status} = 'FAILED'`,
    ),
    check(
      'github_check_run_deliveries_provider_completion',
      sql`(${table.status} = 'COMPLETED') = (${table.providerDeliveredAt} is not null)`,
    ),
    check(
      'github_check_run_deliveries_payload_quiz',
      sql`(
        ${table.payload}->>'kind' = 'action_required'
        and ${table.quizId} is not null
        and ${table.payload}->>'quizId' = ${table.quizId}::text
      ) or (
        ${table.payload}->>'kind' = 'failure'
        and ${table.quizId} is null
        and ${table.payload}->>'failure' in ('configuration', 'quiz_generation')
      )`,
    ),
  ],
);

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tokenHash: varchar('token_hash', { length: 64 }).notNull(),
    csrfTokenHash: varchar('csrf_token_hash', { length: 64 }).notNull(),
    githubUserId: githubId('github_user_id')
      .notNull()
      .references(() => users.githubUserId, {
        onDelete: 'cascade',
        onUpdate: 'cascade',
      }),
    expiresAt: timestampColumn('expires_at').notNull(),
    lastSeenAt: timestampColumn('last_seen_at').defaultNow().notNull(),
    revokedAt: timestampColumn('revoked_at'),
    createdAt: timestampColumn('created_at').defaultNow().notNull(),
    updatedAt: timestampColumn('updated_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('sessions_token_hash_unique').on(table.tokenHash),
    uniqueIndex('sessions_csrf_token_hash_unique').on(table.csrfTokenHash),
    index('sessions_user_expires_idx').on(table.githubUserId, table.expiresAt),
    index('sessions_active_expiry_idx')
      .on(table.expiresAt)
      .where(sql`${table.revokedAt} is null`),
    check(
      'sessions_token_hash_format',
      sql`${table.tokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      'sessions_csrf_token_hash_format',
      sql`${table.csrfTokenHash} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type GithubInstallation = typeof githubInstallations.$inferSelect;
export type NewGithubInstallation = typeof githubInstallations.$inferInsert;
export type Repository = typeof repositories.$inferSelect;
export type NewRepository = typeof repositories.$inferInsert;
export type PullRequest = typeof pullRequests.$inferSelect;
export type NewPullRequest = typeof pullRequests.$inferInsert;
export type OpenRouterCredential = typeof openrouterCredentials.$inferSelect;
export type NewOpenRouterCredential = typeof openrouterCredentials.$inferInsert;
export type Quiz = typeof quizzes.$inferSelect;
export type NewQuiz = typeof quizzes.$inferInsert;
export type Question = typeof questions.$inferSelect;
export type NewQuestion = typeof questions.$inferInsert;
export type QuizAttempt = typeof quizAttempts.$inferSelect;
export type NewQuizAttempt = typeof quizAttempts.$inferInsert;
export type Answer = typeof answers.$inferSelect;
export type NewAnswer = typeof answers.$inferInsert;
export type ComprehensionEvidence = typeof comprehensionEvidence.$inferSelect;
export type NewComprehensionEvidence =
  typeof comprehensionEvidence.$inferInsert;
export type GithubCheckRun = typeof githubCheckRuns.$inferSelect;
export type NewGithubCheckRun = typeof githubCheckRuns.$inferInsert;
export type GithubComment = typeof githubComments.$inferSelect;
export type NewGithubComment = typeof githubComments.$inferInsert;
export type WebhookDelivery = typeof webhookDeliveries.$inferSelect;
export type NewWebhookDelivery = typeof webhookDeliveries.$inferInsert;
export type BackgroundJob = typeof backgroundJobs.$inferSelect;
export type NewBackgroundJob = typeof backgroundJobs.$inferInsert;
export type GithubCheckRunDelivery =
  typeof githubCheckRunDeliveries.$inferSelect;
export type NewGithubCheckRunDelivery =
  typeof githubCheckRunDeliveries.$inferInsert;
export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
