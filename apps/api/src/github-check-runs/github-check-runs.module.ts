import { randomUUID } from 'node:crypto';

import { Module } from '@nestjs/common';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import {
  createGitHubAppClientFactory,
  type CognitiveReviewGitHubInstallationClientFactory,
} from '@cognitive-review/github';

import applicationConfig from '../configuration/namespaces/application.config';
import githubConfig from '../configuration/namespaces/github.config';
import { DatabaseModule } from '../database/database.module';
import { DatabaseGithubCheckRunIntentAdapter } from './database-github-check-run-intent.adapter';
import { GithubCheckRunDispatcherService } from './github-check-run-dispatcher.service';
import {
  GITHUB_CHECK_RUN_BATCH_DISPATCHER,
  GITHUB_CHECK_RUN_DISPATCHER_OPTIONS,
  GITHUB_CHECK_RUN_INTENT_PERSISTENCE,
  GITHUB_INSTALLATION_CLIENT_FACTORY,
  type GithubCheckRunDispatcherOptions,
} from './github-check-run-dispatcher.ports';
import { GithubCheckRunPollerService } from './github-check-run-poller.service';

export const GITHUB_CHECK_RUN_REQUEST_TIMEOUT_MS = 20_000;
export const GITHUB_CHECK_RUN_RECONCILIATION_PAGE_LIMIT = 10;
// createCheckRun may consume every reconciliation GET before issuing its POST.
export const GITHUB_CHECK_RUN_MAX_PROVIDER_REQUESTS =
  GITHUB_CHECK_RUN_RECONCILIATION_PAGE_LIMIT + 1;
// Leave time to fence and persist the provider result before the lease expires.
export const GITHUB_CHECK_RUN_PERSISTENCE_MARGIN_MS = 60_000;
export const GITHUB_CHECK_RUN_POLL_INTERVAL_MS = 1_000;
export const GITHUB_CHECK_RUN_LEASE_DURATION_SECONDS = 5 * 60;
export const GITHUB_CHECK_RUN_MAX_BATCH_SIZE = 10;

export function createGithubCheckRunDispatcherOptions(
  applicationUrl: string,
  claimantId = `github-check-run:${randomUUID()}`,
): GithubCheckRunDispatcherOptions {
  return Object.freeze({
    claimantId,
    detailsUrl: new URL(applicationUrl).toString(),
    leaseDurationSeconds: GITHUB_CHECK_RUN_LEASE_DURATION_SECONDS,
    maxBatchSize: GITHUB_CHECK_RUN_MAX_BATCH_SIZE,
    pollIntervalMs: GITHUB_CHECK_RUN_POLL_INTERVAL_MS,
  });
}

export function createGithubInstallationClientFactory(
  configuration: ConfigType<typeof githubConfig>,
): CognitiveReviewGitHubInstallationClientFactory {
  return createGitHubAppClientFactory(
    {
      appId: configuration.appId,
      privateKey: configuration.privateKey,
    },
    {
      requestTimeoutMs: GITHUB_CHECK_RUN_REQUEST_TIMEOUT_MS,
    },
  );
}

@Module({
  imports: [
    ConfigModule.forFeature(applicationConfig),
    ConfigModule.forFeature(githubConfig),
    DatabaseModule,
  ],
  providers: [
    DatabaseGithubCheckRunIntentAdapter,
    GithubCheckRunDispatcherService,
    GithubCheckRunPollerService,
    {
      provide: GITHUB_CHECK_RUN_BATCH_DISPATCHER,
      useExisting: GithubCheckRunDispatcherService,
    },
    {
      provide: GITHUB_CHECK_RUN_INTENT_PERSISTENCE,
      useExisting: DatabaseGithubCheckRunIntentAdapter,
    },
    {
      provide: GITHUB_INSTALLATION_CLIENT_FACTORY,
      inject: [githubConfig.KEY],
      useFactory: createGithubInstallationClientFactory,
    },
    {
      provide: GITHUB_CHECK_RUN_DISPATCHER_OPTIONS,
      inject: [applicationConfig.KEY],
      useFactory: (
        configuration: ConfigType<typeof applicationConfig>,
      ): GithubCheckRunDispatcherOptions =>
        createGithubCheckRunDispatcherOptions(configuration.url),
    },
  ],
  exports: [GITHUB_INSTALLATION_CLIENT_FACTORY],
})
export class GithubCheckRunsModule {}
