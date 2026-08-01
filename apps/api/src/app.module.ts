import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ApplicationConfigurationModule } from './configuration/application-configuration.module';
import { DatabaseModule } from './database/database.module';
import { GithubCheckRunsModule } from './github-check-runs/github-check-runs.module';
import { GithubWebhooksModule } from './github-webhooks/github-webhooks.module';
import { QuizGenerationModule } from './quiz-generation/quiz-generation.module';

@Module({
  imports: [
    ApplicationConfigurationModule,
    DatabaseModule,
    GithubCheckRunsModule,
    GithubWebhooksModule,
    QuizGenerationModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
