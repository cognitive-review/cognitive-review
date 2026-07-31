import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

export const REQUEST_ID_HEADER = 'x-request-id';
export const GITHUB_DELIVERY_HEADER = 'x-github-delivery';

export type CorrelationSource =
  'github_delivery' | 'request_header' | 'generated';

export interface RequestContext {
  requestId: string;
  correlationSource: CorrelationSource;
}

const requestContextStorage = new AsyncLocalStorage<RequestContext>();

function readHeader(
  headers: IncomingHttpHeaders,
  expectedName: string,
): string | undefined {
  const entry = Object.entries(headers).find(
    ([name]) => name.toLowerCase() === expectedName,
  );
  const rawValue = entry?.[1];
  const value = Array.isArray(rawValue) ? rawValue[0] : rawValue;

  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return /^[A-Za-z0-9._:/-]{1,200}$/.test(trimmed) ? trimmed : undefined;
}

export function resolveRequestCorrelation(
  headers: IncomingHttpHeaders,
  generateRequestId: () => string = randomUUID,
): RequestContext {
  const githubDeliveryId = readHeader(headers, GITHUB_DELIVERY_HEADER);
  if (githubDeliveryId !== undefined) {
    return {
      requestId: githubDeliveryId,
      correlationSource: 'github_delivery',
    };
  }

  const incomingRequestId = readHeader(headers, REQUEST_ID_HEADER);
  if (incomingRequestId !== undefined) {
    return {
      requestId: incomingRequestId,
      correlationSource: 'request_header',
    };
  }

  return {
    requestId: generateRequestId(),
    correlationSource: 'generated',
  };
}

export function getRequestContext(): RequestContext | undefined {
  return requestContextStorage.getStore();
}

export function runWithRequestContext<T>(
  context: RequestContext,
  callback: () => T,
): T {
  return requestContextStorage.run(context, callback);
}
