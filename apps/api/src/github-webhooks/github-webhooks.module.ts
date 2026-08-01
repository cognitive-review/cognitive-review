import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { parseAndVerifyGitHubWebhook } from '@cognitive-review/github';

import githubConfig from '../configuration/namespaces/github.config';
import { DatabaseModule } from '../database/database.module';
import { DatabaseGithubWebhookPersistenceAdapter } from './database-github-webhook-persistence.adapter';
import { GithubWebhookController } from './github-webhook.controller';
import { GithubWebhookExceptionFilter } from './github-webhook.exception-filter';
import {
  GITHUB_WEBHOOK_PARSER,
  GITHUB_WEBHOOK_PERSISTENCE,
  type GithubWebhookParser,
} from './github-webhook.ports';
import { GithubWebhookService } from './github-webhook.service';

const githubWebhookParser: GithubWebhookParser = {
  parseAndVerify: parseAndVerifyGitHubWebhook,
};

@Module({
  imports: [ConfigModule.forFeature(githubConfig), DatabaseModule],
  controllers: [GithubWebhookController],
  providers: [
    GithubWebhookExceptionFilter,
    GithubWebhookService,
    DatabaseGithubWebhookPersistenceAdapter,
    {
      provide: GITHUB_WEBHOOK_PARSER,
      useValue: githubWebhookParser,
    },
    {
      provide: GITHUB_WEBHOOK_PERSISTENCE,
      useExisting: DatabaseGithubWebhookPersistenceAdapter,
    },
  ],
})
export class GithubWebhooksModule {}
