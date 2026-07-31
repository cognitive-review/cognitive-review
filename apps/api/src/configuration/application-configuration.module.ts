import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { validateRuntimeEnvironment } from './load-runtime-configuration';
import applicationConfig from './namespaces/application.config';
import databaseConfig from './namespaces/database.config';
import githubConfig from './namespaces/github.config';
import openRouterConfig from './namespaces/open-router.config';
import repositoryAnalysisConfig from './namespaces/repository-analysis.config';
import sessionConfig from './namespaces/session.config';

@Module({
  imports: [
    ConfigModule.forRoot({
      cache: true,
      envFilePath: '../../.env',
      isGlobal: true,
      load: [
        applicationConfig,
        databaseConfig,
        githubConfig,
        openRouterConfig,
        repositoryAnalysisConfig,
        sessionConfig,
      ],
      skipProcessEnv: true,
      validate: validateRuntimeEnvironment,
    }),
  ],
})
export class ApplicationConfigurationModule {}
