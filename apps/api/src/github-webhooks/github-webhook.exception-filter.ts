import {
  ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpStatus,
} from '@nestjs/common';

import { GithubWebhookApplicationError } from './github-webhook.errors';

interface HttpResponse {
  status(statusCode: number): HttpResponse;
  json(body: GithubWebhookErrorResponse): void;
}

interface GithubWebhookErrorResponse {
  readonly statusCode: number;
  readonly code: string;
  readonly message: string;
}

function httpStatusFor(error: GithubWebhookApplicationError): number {
  switch (error.code) {
    case 'GITHUB_WEBHOOK_AUTHENTICATION_FAILED':
      return HttpStatus.UNAUTHORIZED;
    case 'GITHUB_WEBHOOK_HEADERS_INVALID':
    case 'GITHUB_WEBHOOK_PAYLOAD_INVALID':
      return HttpStatus.BAD_REQUEST;
    case 'GITHUB_WEBHOOK_CONFIGURATION_UNAVAILABLE':
    case 'GITHUB_WEBHOOK_PERSISTENCE_UNAVAILABLE':
      return HttpStatus.SERVICE_UNAVAILABLE;
    case 'GITHUB_WEBHOOK_PROCESSING_FAILED':
      return HttpStatus.INTERNAL_SERVER_ERROR;
  }
}

@Catch(GithubWebhookApplicationError)
export class GithubWebhookExceptionFilter implements ExceptionFilter {
  catch(exception: GithubWebhookApplicationError, host: ArgumentsHost): void {
    const statusCode = httpStatusFor(exception);
    const response = host.switchToHttp().getResponse<HttpResponse>();

    response.status(statusCode).json({
      statusCode,
      code: exception.code,
      message: exception.message,
    });
  }
}
