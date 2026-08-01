import { RequestMethod } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  json,
  raw,
  urlencoded,
  type ErrorRequestHandler,
  type RequestHandler,
} from 'express';

import type { JsonLogger } from './logging/json-logger';
import { createRequestLoggingMiddleware } from './logging/request-logging.middleware';

/**
 * GitHub does not deliver webhook payloads larger than 25 MB. Matching that
 * documented cap prevents Nest's default 100 kB JSON limit from rejecting a
 * payload that GitHub can legitimately send while still keeping a finite cap.
 */
export const GITHUB_WEBHOOK_JSON_BODY_LIMIT_BYTES = 25 * 1024 * 1024;
export const API_JSON_BODY_LIMIT_BYTES = 100 * 1024;

export interface ApiApplicationBodyLimits {
  readonly apiJsonBodyLimitBytes?: number;
  readonly githubWebhookBodyLimitBytes?: number;
}

function requirePositiveBodyLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }

  return value;
}

function exactGithubWebhookRawBodyParser(limit: number): RequestHandler {
  const parseRawBody = raw({
    limit,
    type: 'application/json',
  });

  return (request, response, next) => {
    if (request.method === 'POST' && request.path === '/webhooks/github') {
      parseRawBody(request, response, next);
      return;
    }

    next();
  };
}

function errorProperty(error: unknown, key: string): unknown {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }

  return Reflect.get(error, key);
}

const handlePayloadTooLarge: ErrorRequestHandler = (
  error: unknown,
  _request,
  response,
  next,
) => {
  const isPayloadTooLarge =
    errorProperty(error, 'status') === 413 ||
    errorProperty(error, 'statusCode') === 413 ||
    errorProperty(error, 'type') === 'entity.too.large';

  if (!isPayloadTooLarge) {
    next(error);
    return;
  }

  response.status(413).json({
    statusCode: 413,
    code: 'REQUEST_BODY_TOO_LARGE',
    message: 'Request body exceeds the configured limit',
  });
};

export function configureApiApplication(
  app: NestExpressApplication,
  applicationLogger: JsonLogger,
  limits: ApiApplicationBodyLimits = {},
): void {
  const apiJsonBodyLimit = requirePositiveBodyLimit(
    limits.apiJsonBodyLimitBytes ?? API_JSON_BODY_LIMIT_BYTES,
    'API JSON body limit',
  );
  const githubWebhookBodyLimit = requirePositiveBodyLimit(
    limits.githubWebhookBodyLimitBytes ?? GITHUB_WEBHOOK_JSON_BODY_LIMIT_BYTES,
    'GitHub webhook body limit',
  );

  // Nest's global parser is disabled at application creation. Only this exact
  // route receives raw bytes; every other JSON route keeps the small API cap.
  app.use(exactGithubWebhookRawBodyParser(githubWebhookBodyLimit));
  app.use(json({ limit: apiJsonBodyLimit }));
  app.use(urlencoded({ extended: true, limit: apiJsonBodyLimit }));
  app.use(handlePayloadTooLarge);
  app.use(createRequestLoggingMiddleware(applicationLogger));
  app.setGlobalPrefix('api', {
    exclude: [{ path: 'webhooks/github', method: RequestMethod.POST }],
  });
  app.enableShutdownHooks();
}
