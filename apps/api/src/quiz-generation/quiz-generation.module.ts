import { Module } from '@nestjs/common';
import { ConfigModule, type ConfigType } from '@nestjs/config';
import {
  createGenerateQuizJobPersistence,
  createGeneratedQuizPersistence,
  createGithubCheckRunDeliveryOutboxPersistence,
} from '@cognitive-review/database';
import { createOpenRouterQuizGenerator } from '@cognitive-review/quiz-engine';

import applicationConfig from '../configuration/namespaces/application.config';
import openRouterConfig from '../configuration/namespaces/open-router.config';
import repositoryAnalysisConfig from '../configuration/namespaces/repository-analysis.config';
import { DatabaseModule } from '../database/database.module';
import { DatabaseService } from '../database/database.service';
import { GITHUB_INSTALLATION_CLIENT_FACTORY } from '../github-check-runs/github-check-run-dispatcher.ports';
import { GithubCheckRunsModule } from '../github-check-runs/github-check-runs.module';
import { DatabaseOpenRouterCredentialReader } from './database-openrouter-credential-reader';
import { OPENROUTER_CREDENTIAL_READER } from './openrouter-credential.ports';
import { OpenRouterCredentialService } from './openrouter-credential.service';
import {
  QUIZ_CHECK_RUN_DELIVERY_BATCH_DISPATCHER,
  QUIZ_CHECK_RUN_DELIVERY_CLIENT_FACTORY,
  QUIZ_CHECK_RUN_DELIVERY_OPTIONS,
  QUIZ_CHECK_RUN_DELIVERY_PERSISTENCE,
} from './quiz-check-run-delivery-dispatcher.ports';
import { QuizCheckRunDeliveryDispatcherService } from './quiz-check-run-delivery-dispatcher.service';
import { QuizCheckRunDeliveryPollerService } from './quiz-check-run-delivery-poller.service';
import { QuizGenerationContextService } from './quiz-generation-context.service';
import {
  GENERATED_QUIZ_PERSISTENCE,
  QUIZ_GENERATION_BATCH_DISPATCHER,
  QUIZ_GENERATION_CHECK_RUN_OUTBOX,
  QUIZ_GENERATION_CONTEXT_PREPARER,
  QUIZ_GENERATION_CREDENTIAL_PROVIDER,
  QUIZ_GENERATION_DISPATCHER_OPTIONS,
  QUIZ_GENERATION_JOB_PERSISTENCE,
  QUIZ_GENERATOR,
  type QuizGenerationDispatcherOptions,
} from './quiz-generation-dispatcher.ports';
import { QuizGenerationDispatcherService } from './quiz-generation-dispatcher.service';
import { QuizGenerationPollerService } from './quiz-generation-poller.service';
import {
  createQuizCheckRunDeliveryOptions,
  createQuizGenerationDispatcherOptions,
  QUIZ_GENERATION_OPENROUTER_TIMEOUT_MS,
} from './quiz-generation-worker-options';

const QUIZ_CHECK_RUN_DELIVERY_OUTBOX = Symbol('QUIZ_CHECK_RUN_DELIVERY_OUTBOX');

@Module({
  imports: [
    ConfigModule.forFeature(applicationConfig),
    ConfigModule.forFeature(openRouterConfig),
    ConfigModule.forFeature(repositoryAnalysisConfig),
    DatabaseModule,
    GithubCheckRunsModule,
  ],
  providers: [
    DatabaseOpenRouterCredentialReader,
    OpenRouterCredentialService,
    QuizGenerationContextService,
    QuizGenerationDispatcherService,
    QuizGenerationPollerService,
    QuizCheckRunDeliveryDispatcherService,
    QuizCheckRunDeliveryPollerService,
    {
      provide: OPENROUTER_CREDENTIAL_READER,
      useExisting: DatabaseOpenRouterCredentialReader,
    },
    {
      provide: QUIZ_GENERATION_CREDENTIAL_PROVIDER,
      useExisting: OpenRouterCredentialService,
    },
    {
      provide: QUIZ_GENERATION_CONTEXT_PREPARER,
      useExisting: QuizGenerationContextService,
    },
    {
      provide: QUIZ_GENERATOR,
      useFactory: () =>
        createOpenRouterQuizGenerator({
          timeoutMs: QUIZ_GENERATION_OPENROUTER_TIMEOUT_MS,
        }),
    },
    {
      provide: QUIZ_GENERATION_JOB_PERSISTENCE,
      inject: [DatabaseService],
      useFactory: (database: DatabaseService) =>
        createGenerateQuizJobPersistence(database.db),
    },
    {
      provide: GENERATED_QUIZ_PERSISTENCE,
      inject: [DatabaseService],
      useFactory: (database: DatabaseService) =>
        createGeneratedQuizPersistence(database.db),
    },
    {
      provide: QUIZ_CHECK_RUN_DELIVERY_OUTBOX,
      inject: [DatabaseService],
      useFactory: (database: DatabaseService) =>
        createGithubCheckRunDeliveryOutboxPersistence(database.db),
    },
    {
      provide: QUIZ_GENERATION_CHECK_RUN_OUTBOX,
      useExisting: QUIZ_CHECK_RUN_DELIVERY_OUTBOX,
    },
    {
      provide: QUIZ_CHECK_RUN_DELIVERY_PERSISTENCE,
      useExisting: QUIZ_CHECK_RUN_DELIVERY_OUTBOX,
    },
    {
      provide: QUIZ_GENERATION_BATCH_DISPATCHER,
      useExisting: QuizGenerationDispatcherService,
    },
    {
      provide: QUIZ_CHECK_RUN_DELIVERY_BATCH_DISPATCHER,
      useExisting: QuizCheckRunDeliveryDispatcherService,
    },
    {
      provide: QUIZ_CHECK_RUN_DELIVERY_CLIENT_FACTORY,
      useExisting: GITHUB_INSTALLATION_CLIENT_FACTORY,
    },
    {
      provide: QUIZ_GENERATION_DISPATCHER_OPTIONS,
      inject: [applicationConfig.KEY, repositoryAnalysisConfig.KEY],
      useFactory: (
        application: ConfigType<typeof applicationConfig>,
        repositoryAnalysis: ConfigType<typeof repositoryAnalysisConfig>,
      ): QuizGenerationDispatcherOptions =>
        createQuizGenerationDispatcherOptions(
          application.url,
          repositoryAnalysis.maxFiles,
        ),
    },
    {
      provide: QUIZ_CHECK_RUN_DELIVERY_OPTIONS,
      useFactory: createQuizCheckRunDeliveryOptions,
    },
  ],
  exports: [QuizGenerationContextService],
})
export class QuizGenerationModule {}
