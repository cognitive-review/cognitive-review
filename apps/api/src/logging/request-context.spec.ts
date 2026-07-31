import type { IncomingMessage, ServerResponse } from 'node:http';
import { JsonLogger } from './json-logger';
import {
  getRequestContext,
  resolveRequestCorrelation,
  type RequestContext,
} from './request-context';
import { createRequestLoggingMiddleware } from './request-logging.middleware';

describe('request correlation', () => {
  it('prefers a GitHub delivery ID over an incoming request ID', () => {
    expect(
      resolveRequestCorrelation({
        'x-github-delivery': 'delivery-123',
        'x-request-id': 'request-456',
      }),
    ).toEqual({
      requestId: 'delivery-123',
      correlationSource: 'github_delivery',
    });
  });

  it('uses a valid incoming request ID and generates one when none is usable', () => {
    expect(resolveRequestCorrelation({ 'x-request-id': 'request-456' })).toEqual(
      {
        requestId: 'request-456',
        correlationSource: 'request_header',
      },
    );

    expect(
      resolveRequestCorrelation(
        { 'x-request-id': 'invalid request id' },
        () => 'generated-789',
      ),
    ).toEqual({
      requestId: 'generated-789',
      correlationSource: 'generated',
    });
  });

  it('adds correlation to request logs without logging bodies or query values', () => {
    const lines: string[] = [];
    const logger = new JsonLogger({
      service: 'test-api',
      now: () => new Date('2026-07-31T12:00:00.000Z'),
      write: (line) => lines.push(line),
    });
    let finishListener: (() => void) | undefined;
    const responseHeaders: Record<string, string | number | readonly string[]> =
      {};
    const responseShape = {
      statusCode: 204,
      setHeader(
        name: string,
        value: string | number | readonly string[],
      ): void {
        responseHeaders[name] = value;
      },
      once(event: string, listener: () => void) {
        if (event === 'finish') {
          finishListener = listener;
        }
        return this;
      },
    };
    const request = {
      headers: { 'x-github-delivery': 'delivery-123' },
      method: 'POST',
      originalUrl: '/webhooks/github?api_key=query-secret',
      body: { sessionSecret: 'body-secret' },
    } as unknown as IncomingMessage;
    const response = responseShape as unknown as ServerResponse;
    let contextSeenByHandler: RequestContext | undefined;

    createRequestLoggingMiddleware(logger)(request, response, () => {
      contextSeenByHandler = getRequestContext();
    });
    finishListener?.();

    const records = lines.map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    expect(contextSeenByHandler).toEqual({
      requestId: 'delivery-123',
      correlationSource: 'github_delivery',
    });
    expect(responseHeaders['x-request-id']).toBe('delivery-123');
    expect(records).toHaveLength(2);
    expect(records.every((record) => record.requestId === 'delivery-123')).toBe(
      true,
    );
    expect(lines.join('')).toContain('/webhooks/github');
    expect(lines.join('')).not.toContain('query-secret');
    expect(lines.join('')).not.toContain('body-secret');
  });
});
