import type { IncomingHttpHeaders } from 'node:http';

import {
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  type RawBodyRequest,
  Req,
  UseFilters,
} from '@nestjs/common';

import { GithubWebhookExceptionFilter } from './github-webhook.exception-filter';
import {
  GithubWebhookService,
  type GithubWebhookAcknowledgement,
} from './github-webhook.service';

interface GithubWebhookHttpRequest {
  readonly headers: IncomingHttpHeaders;
}

@Controller('webhooks/github')
@UseFilters(GithubWebhookExceptionFilter)
export class GithubWebhookController {
  constructor(private readonly githubWebhookService: GithubWebhookService) {}

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  async ingest(
    @Req() request: RawBodyRequest<GithubWebhookHttpRequest>,
  ): Promise<GithubWebhookAcknowledgement> {
    return this.githubWebhookService.ingest(request.rawBody, request.headers);
  }
}
