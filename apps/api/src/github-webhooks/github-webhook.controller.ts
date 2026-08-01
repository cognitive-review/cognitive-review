import type { IncomingHttpHeaders } from 'node:http';

import {
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseFilters,
} from '@nestjs/common';

import { GithubWebhookExceptionFilter } from './github-webhook.exception-filter';
import {
  GithubWebhookService,
  type GithubWebhookAcknowledgement,
} from './github-webhook.service';

interface GithubWebhookHttpRequest {
  readonly body: unknown;
  readonly headers: IncomingHttpHeaders;
}

@Controller('webhooks/github')
@UseFilters(GithubWebhookExceptionFilter)
export class GithubWebhookController {
  constructor(private readonly githubWebhookService: GithubWebhookService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  async ingest(
    @Req() request: GithubWebhookHttpRequest,
  ): Promise<GithubWebhookAcknowledgement> {
    const rawBody = Buffer.isBuffer(request.body) ? request.body : undefined;
    return this.githubWebhookService.ingest(rawBody, request.headers);
  }
}
