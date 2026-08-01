import type { ConfigType } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureApiApplication } from './app.setup';
import applicationConfig from './configuration/namespaces/application.config';
import { JsonLogger } from './logging/json-logger';

const logger = new JsonLogger({
  service: 'cognitive-review-api',
  environment: process.env['NODE_ENV'] ?? 'development',
});

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    abortOnError: false,
    bodyParser: false,
    logger,
  });
  configureApiApplication(app, logger);

  const configuration = app.get<ConfigType<typeof applicationConfig>>(
    applicationConfig.KEY,
  );
  await app.listen(configuration.port);
}

void bootstrap().catch((error: unknown) => {
  logger.fatal('Application failed to start', error);
  process.exitCode = 1;
});
