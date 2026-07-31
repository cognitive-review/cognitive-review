import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { JsonLogger } from './logging/json-logger';
import { createRequestLoggingMiddleware } from './logging/request-logging.middleware';

const logger = new JsonLogger({
  service: 'cognitive-review-api',
  environment: process.env.NODE_ENV ?? 'development',
});

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    abortOnError: false,
    logger,
  });
  app.use(createRequestLoggingMiddleware(logger));
  app.setGlobalPrefix('api');
  app.enableShutdownHooks();

  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
}

void bootstrap().catch((error: unknown) => {
  logger.fatal('Application failed to start', error);
  process.exitCode = 1;
});
