import type { IncomingHttpHeaders } from 'node:http';
import type { JsonLogger } from './json-logger';
import {
  REQUEST_ID_HEADER,
  resolveRequestCorrelation,
  runWithRequestContext,
} from './request-context';

interface CorrelatedRequest {
  readonly headers: IncomingHttpHeaders;
  readonly method?: string;
  originalUrl?: string;
  requestId?: string;
  readonly url?: string;
}

interface CorrelatedResponse {
  readonly statusCode: number;
  once(event: 'finish', listener: () => void): unknown;
  setHeader(name: string, value: string): unknown;
}

function requestPath(request: CorrelatedRequest): string {
  return (request.originalUrl ?? request.url ?? '/').split('?', 1)[0] ?? '/';
}

/**
 * Logs allowlisted request metadata only. In particular, request headers, query
 * values, and request bodies never enter a log record.
 */
export function createRequestLoggingMiddleware(logger: JsonLogger) {
  return (
    request: CorrelatedRequest,
    response: CorrelatedResponse,
    next: () => void,
  ): void => {
    const context = resolveRequestCorrelation(request.headers);
    const startedAt = process.hrtime.bigint();
    const method = request.method ?? 'UNKNOWN';
    const path = requestPath(request);

    request.requestId = context.requestId;
    response.setHeader(REQUEST_ID_HEADER, context.requestId);

    runWithRequestContext(context, () => {
      logger.log('HTTP request started', {
        event: 'http.request.started',
        http: { method, path },
      });

      response.once('finish', () => {
        runWithRequestContext(context, () => {
          const durationMs =
            Number(process.hrtime.bigint() - startedAt) / 1_000_000;
          logger.log('HTTP request completed', {
            event: 'http.request.completed',
            http: {
              method,
              path,
              statusCode: response.statusCode,
              durationMs: Math.round(durationMs * 100) / 100,
            },
          });
        });
      });

      next();
    });
  };
}
