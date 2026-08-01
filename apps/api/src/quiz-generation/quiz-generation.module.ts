import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import openRouterConfig from '../configuration/namespaces/open-router.config';
import repositoryAnalysisConfig from '../configuration/namespaces/repository-analysis.config';
import { GithubCheckRunsModule } from '../github-check-runs/github-check-runs.module';
import { QuizGenerationContextService } from './quiz-generation-context.service';

@Module({
  imports: [
    ConfigModule.forFeature(openRouterConfig),
    ConfigModule.forFeature(repositoryAnalysisConfig),
    GithubCheckRunsModule,
  ],
  providers: [QuizGenerationContextService],
  exports: [QuizGenerationContextService],
})
export class QuizGenerationModule {}
