import { pgEnum } from 'drizzle-orm/pg-core';

export const githubInstallationStatusEnum = pgEnum(
  'github_installation_status',
  ['ACTIVE', 'SUSPENDED', 'DELETED'],
);

export const pullRequestStateEnum = pgEnum('pull_request_state', [
  'OPEN',
  'CLOSED',
  'MERGED',
]);

export const quizStatusEnum = pgEnum('quiz_status', [
  'PENDING',
  'GENERATING',
  'READY',
  'FAILED',
  'SUPERSEDED',
]);

export const questionTypeEnum = pgEnum('question_type', [
  'single_choice',
  'completion',
  'short_answer',
]);

export const quizAttemptStatusEnum = pgEnum('quiz_attempt_status', [
  'IN_PROGRESS',
  'GRADING',
  'COMPLETED',
  'FAILED',
]);

export const githubCheckStatusEnum = pgEnum('github_check_status', [
  'queued',
  'in_progress',
  'completed',
]);

export const githubCheckConclusionEnum = pgEnum('github_check_conclusion', [
  'action_required',
  'success',
  'failure',
  'neutral',
  'cancelled',
  'skipped',
  'timed_out',
  'stale',
  'startup_failure',
]);

export const webhookDeliveryStatusEnum = pgEnum('webhook_delivery_status', [
  'RECEIVED',
  'PROCESSING',
  'PROCESSED',
  'FAILED',
  'IGNORED',
]);

export const backgroundJobTypeEnum = pgEnum('background_job_type', [
  'GENERATE_QUIZ',
]);

export const backgroundJobStatusEnum = pgEnum('background_job_status', [
  'PENDING',
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'SUPERSEDED',
]);

export const githubCheckRunDeliveryStatusEnum = pgEnum(
  'github_check_run_delivery_status',
  ['PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'SUPERSEDED'],
);
