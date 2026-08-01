import { RequestMethod } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';

import type { JsonLogger } from './logging/json-logger';
import { createRequestLoggingMiddleware } from './logging/request-logging.middleware';

/**
 * GitHub does not deliver webhook payloads larger than 25 MB. Matching that
 * documented cap prevents Nest's default 100 kB JSON limit from rejecting a
 * payload that GitHub can legitimately send while still keeping a finite cap.
 */
export const GITHUB_WEBHOOK_JSON_BODY_LIMIT_BYTES = 25 * 1024 * 1024;

export function configureApiApplication(
  app: NestExpressApplication,
  applicationLogger: JsonLogger,
): void {
  app.useBodyParser('json', {
    limit: GITHUB_WEBHOOK_JSON_BODY_LIMIT_BYTES,
  });
  app.use(createRequestLoggingMiddleware(applicationLogger));
  app.setGlobalPrefix('api', {
    exclude: [{ path: 'webhooks/github', method: RequestMethod.POST }],
  });
  app.enableShutdownHooks();
}
