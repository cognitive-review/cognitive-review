import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import {
  answers,
  backgroundJobs,
  comprehensionEvidence,
  githubCheckRunDeliveries,
  githubCheckRuns,
  githubComments,
  githubInstallations,
  openrouterCredentials,
  pullRequests,
  questions,
  quizAttempts,
  quizzes,
  repositories,
  sessions,
  users,
  webhookDeliveries,
} from './tables.js';

const tables = [
  users,
  githubInstallations,
  repositories,
  pullRequests,
  openrouterCredentials,
  quizzes,
  questions,
  quizAttempts,
  answers,
  comprehensionEvidence,
  githubCheckRuns,
  githubComments,
  webhookDeliveries,
  backgroundJobs,
  githubCheckRunDeliveries,
  sessions,
];

function uniqueColumnSets(table: Parameters<typeof getTableConfig>[0]) {
  return getTableConfig(table).uniqueConstraints.map((constraint) =>
    constraint.columns.map((column) => column.name),
  );
}

describe('MVP database schema', () => {
  it('defines every required table with a primary key', () => {
    expect(tables.map((table) => getTableConfig(table).name)).toEqual([
      'users',
      'github_installations',
      'repositories',
      'pull_requests',
      'openrouter_credentials',
      'quizzes',
      'questions',
      'quiz_attempts',
      'answers',
      'comprehension_evidence',
      'github_check_runs',
      'github_comments',
      'webhook_deliveries',
      'background_jobs',
      'github_check_run_deliveries',
      'sessions',
    ]);

    for (const table of tables) {
      expect(
        getTableConfig(table).columns.some((column) => column.primary),
        `${getTableConfig(table).name} should have a primary key`,
      ).toBe(true);
    }
  });

  it('prevents duplicate quizzes and reviewer attempts', () => {
    expect(uniqueColumnSets(quizzes)).toContainEqual([
      'repository_id',
      'pull_request_number',
      'head_sha',
    ]);
    expect(uniqueColumnSets(quizAttempts)).toContainEqual([
      'quiz_id',
      'github_user_id',
      'attempt_number',
    ]);
    expect(
      getTableConfig(quizAttempts).foreignKeys.some(
        (foreignKey) =>
          foreignKey
            .reference()
            .columns.map((column) => column.name)
            .join() === 'quiz_id,head_sha',
      ),
    ).toBe(true);
  });

  it('enforces idempotent GitHub side effects and webhook ingestion', () => {
    expect(githubCheckRuns.githubCheckRunId.notNull).toBe(false);
    expect(githubCheckRuns.externalId.notNull).toBe(true);
    expect(uniqueColumnSets(githubCheckRuns)).toEqual(
      expect.arrayContaining([
        ['github_check_run_id'],
        ['external_id'],
        ['repository_id', 'pull_request_number', 'head_sha'],
      ]),
    );
    expect(
      getTableConfig(githubCheckRuns).columns.map((column) => column.name),
    ).toEqual(
      expect.arrayContaining([
        'claim_generation',
        'lease_owner',
        'lease_expires_at',
        'creation_attempt_count',
        'max_attempts',
        'next_attempt_at',
        'last_error_code',
        'abandoned_at',
      ]),
    );
    const checkRunConfig = getTableConfig(githubCheckRuns);
    expect(checkRunConfig.indexes.map((index) => index.config.name)).toContain(
      'github_check_runs_creation_poll_idx',
    );
    expect(checkRunConfig.checks.map((check) => check.name)).toEqual(
      expect.arrayContaining([
        'github_check_runs_creation_attempt_count_nonnegative',
        'github_check_runs_max_attempts_positive',
        'github_check_runs_creation_attempts_within_limit',
        'github_check_runs_last_error_code_safe',
        'github_check_runs_abandoned_unfulfilled',
        'github_check_runs_abandoned_error_code',
      ]),
    );
    expect(uniqueColumnSets(githubComments)).toContainEqual([
      'repository_id',
      'pull_request_number',
    ]);
    expect(uniqueColumnSets(webhookDeliveries)).toContainEqual([
      'github_delivery_id',
    ]);
    expect(uniqueColumnSets(backgroundJobs)).toContainEqual([
      'type',
      'repository_id',
      'pull_request_number',
      'head_sha',
    ]);
    const backgroundJobConfig = getTableConfig(backgroundJobs);
    expect(backgroundJobConfig.columns.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        'lease_expires_at',
        'claim_generation',
        'last_error_code',
      ]),
    );
    expect(
      backgroundJobConfig.indexes.map((index) => index.config.name),
    ).toContain('background_jobs_dispatch_poll_idx');
    expect(
      backgroundJobConfig.foreignKeys.map((foreignKey) => foreignKey.getName()),
    ).toContain('background_jobs_quiz_context_fk');
    expect(backgroundJobConfig.checks.map((check) => check.name)).toEqual(
      expect.arrayContaining([
        'background_jobs_lease_pair',
        'background_jobs_claim_generation_nonnegative',
        'background_jobs_last_error_code_safe',
        'background_jobs_last_error_empty',
        'background_jobs_running_lease',
        'background_jobs_completion_state',
        'background_jobs_exhausted_terminal',
        'background_jobs_completed_has_quiz',
      ]),
    );
    expect(uniqueColumnSets(quizzes)).toContainEqual([
      'id',
      'repository_id',
      'pull_request_number',
      'head_sha',
    ]);
    expect(uniqueColumnSets(githubCheckRunDeliveries)).toEqual(
      expect.arrayContaining([['idempotency_key'], ['job_id']]),
    );
    const deliveryConfig = getTableConfig(githubCheckRunDeliveries);
    expect(
      deliveryConfig.foreignKeys.map((foreignKey) => foreignKey.getName()),
    ).toEqual(
      expect.arrayContaining([
        'github_check_run_deliveries_check_context_fk',
        'github_check_run_deliveries_quiz_context_fk',
      ]),
    );
    expect(deliveryConfig.checks.map((check) => check.name)).toEqual(
      expect.arrayContaining([
        'github_check_run_deliveries_running_lease',
        'github_check_run_deliveries_last_error_code_safe',
        'github_check_run_deliveries_payload_quiz',
      ]),
    );
  });

  it('stores one encrypted OpenRouter credential per installation', () => {
    const config = getTableConfig(openrouterCredentials);

    expect(openrouterCredentials.githubInstallationId.primary).toBe(true);
    expect(config.columns.map((column) => column.name)).toEqual(
      expect.arrayContaining([
        'encrypted_api_key',
        'encryption_iv',
        'encryption_auth_tag',
        'key_last_four',
      ]),
    );
  });

  it('stores GitHub PR ordering and repository access revocation state', () => {
    expect(
      getTableConfig(githubInstallations).columns.map((column) => column.name),
    ).toContain('github_updated_at');
    expect(
      getTableConfig(pullRequests).columns.map((column) => column.name),
    ).toContain('github_updated_at');
    expect(
      getTableConfig(repositories).columns.map((column) => column.name),
    ).toEqual(
      expect.arrayContaining(['access_revoked_at', 'access_updated_at']),
    );
    expect(
      getTableConfig(repositories).indexes.map((index) => index.config.name),
    ).toContain('repositories_installation_access_idx');
  });
});
