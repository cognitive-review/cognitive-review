import { generateKeyPairSync } from 'node:crypto';

import {
  createGithubCheckRunDispatcherOptions,
  createGithubInstallationClientFactory,
  GITHUB_CHECK_RUN_LEASE_DURATION_SECONDS,
  GITHUB_CHECK_RUN_MAX_BATCH_SIZE,
  GITHUB_CHECK_RUN_MAX_PROVIDER_REQUESTS,
  GITHUB_CHECK_RUN_PERSISTENCE_MARGIN_MS,
  GITHUB_CHECK_RUN_POLL_INTERVAL_MS,
  GITHUB_CHECK_RUN_REQUEST_TIMEOUT_MS,
} from './github-check-runs.module';

describe('GithubCheckRunsModule providers', () => {
  it('builds immutable dispatcher options from the canonical application URL', () => {
    const options = createGithubCheckRunDispatcherOptions(
      'https://app.cognitivereview.dev',
      'synthetic-worker',
    );

    expect(options).toMatchObject({
      claimantId: 'synthetic-worker',
      detailsUrl: 'https://app.cognitivereview.dev/',
      leaseDurationSeconds: GITHUB_CHECK_RUN_LEASE_DURATION_SECONDS,
      maxBatchSize: GITHUB_CHECK_RUN_MAX_BATCH_SIZE,
      pollIntervalMs: GITHUB_CHECK_RUN_POLL_INTERVAL_MS,
    });
    expect(Object.isFrozen(options)).toBe(true);
  });

  it('keeps the lease above worst-case reconciliation and persistence time', () => {
    const worstCaseProviderDurationMs =
      GITHUB_CHECK_RUN_MAX_PROVIDER_REQUESTS *
      GITHUB_CHECK_RUN_REQUEST_TIMEOUT_MS;

    expect(GITHUB_CHECK_RUN_LEASE_DURATION_SECONDS * 1_000).toBeGreaterThan(
      worstCaseProviderDurationMs + GITHUB_CHECK_RUN_PERSISTENCE_MARGIN_MS,
    );
  });

  it('constructs one installation-client factory from the typed GitHub namespace', () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2_048,
      privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
      publicKeyEncoding: { format: 'pem', type: 'spki' },
    });
    const factory = createGithubInstallationClientFactory({
      appId: 70_001,
      clientId: 'synthetic-client',
      clientSecret: 'synthetic-client-secret',
      privateKey,
      webhookSecret: 'synthetic-webhook-secret',
    });

    expect(factory).toHaveProperty('forInstallation');
    expect(Object.isFrozen(factory)).toBe(true);
    expect(JSON.stringify(factory)).not.toContain(privateKey);
  });
});
