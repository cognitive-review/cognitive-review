import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import {
  answers,
  backgroundJobs,
  comprehensionEvidence,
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
