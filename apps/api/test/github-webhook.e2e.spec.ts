import type { Server } from 'node:http';

import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  ExpressAdapter,
  type NestExpressApplication,
} from '@nestjs/platform-express';
import { parseAndVerifyGitHubWebhook } from '@cognitive-review/github';
import request from 'supertest';

import githubConfig from '../src/configuration/namespaces/github.config';
import { GithubWebhookController } from '../src/github-webhooks/github-webhook.controller';
import { GithubWebhookExceptionFilter } from '../src/github-webhooks/github-webhook.exception-filter';
import {
  GITHUB_WEBHOOK_PARSER,
  GITHUB_WEBHOOK_PERSISTENCE,
  type GithubWebhookPersistencePort,
} from '../src/github-webhooks/github-webhook.ports';
import { GithubWebhookService } from '../src/github-webhooks/github-webhook.service';
import { JsonLogger } from '../src/logging/json-logger';
import {
  API_JSON_BODY_LIMIT_BYTES,
  configureApiApplication,
  GITHUB_WEBHOOK_JSON_BODY_LIMIT_BYTES,
} from '../src/app.setup';
import {
  encodeJson,
  headersFor,
  pullRequestPayload,
  signatureFor,
  WEBHOOK_SECRET,
} from './github-webhook.fixtures';

const configuration = {
  appId: '1',
  clientId: 'synthetic-client',
  clientSecret: 'synthetic-client-secret',
  privateKey: 'synthetic-private-key',
  webhookSecret: WEBHOOK_SECRET,
};

const TEST_API_JSON_BODY_LIMIT_BYTES = 1_024;
const TEST_GITHUB_WEBHOOK_BODY_LIMIT_BYTES = 4_096;

@Controller('body-probe')
class BodyProbeController {
  @Post()
  @HttpCode(200)
  reflect(@Body() body: unknown): unknown {
    return body;
  }
}

function isHttpServer(value: unknown): value is Server {
  return (
    typeof value === 'object' &&
    value !== null &&
    'listen' in value &&
    typeof value.listen === 'function'
  );
}

function createPersistence() {
  const persistence = {
    recordWebhookDelivery: jest.fn<
      ReturnType<GithubWebhookPersistencePort['recordWebhookDelivery']>,
      Parameters<GithubWebhookPersistencePort['recordWebhookDelivery']>
    >(),
    transitionWebhookDelivery: jest.fn<
      ReturnType<GithubWebhookPersistencePort['transitionWebhookDelivery']>,
      Parameters<GithubWebhookPersistencePort['transitionWebhookDelivery']>
    >(),
    persistInstallationWebhook: jest.fn<
      ReturnType<GithubWebhookPersistencePort['persistInstallationWebhook']>,
      Parameters<GithubWebhookPersistencePort['persistInstallationWebhook']>
    >(),
    persistInstallationRepositoriesWebhook: jest.fn<
      ReturnType<
        GithubWebhookPersistencePort['persistInstallationRepositoriesWebhook']
      >,
      Parameters<
        GithubWebhookPersistencePort['persistInstallationRepositoriesWebhook']
      >
    >(),
    persistPullRequestWebhook: jest.fn<
      ReturnType<GithubWebhookPersistencePort['persistPullRequestWebhook']>,
      Parameters<GithubWebhookPersistencePort['persistPullRequestWebhook']>
    >(),
  } satisfies GithubWebhookPersistencePort;

  persistence.recordWebhookDelivery.mockResolvedValue({
    kind: 'recorded',
    status: 'RECEIVED',
  });
  persistence.transitionWebhookDelivery.mockResolvedValue({ attemptCount: 1 });
  persistence.persistInstallationWebhook.mockResolvedValue({
    kind: 'processed',
  });
  persistence.persistInstallationRepositoriesWebhook.mockResolvedValue({
    kind: 'processed',
  });
  persistence.persistPullRequestWebhook.mockResolvedValue({
    kind: 'processed',
  });
  return persistence;
}

describe('POST /webhooks/github', () => {
  let app: NestExpressApplication;
  let server: Server;
  const logLines: string[] = [];
  const persistence = createPersistence();
  const logger = new JsonLogger({
    service: 'cognitive-review-api-test',
    environment: 'test',
    write: (line) => logLines.push(line),
  });

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [BodyProbeController, GithubWebhookController],
      providers: [
        GithubWebhookExceptionFilter,
        GithubWebhookService,
        { provide: githubConfig.KEY, useValue: configuration },
        {
          provide: GITHUB_WEBHOOK_PARSER,
          useValue: { parseAndVerify: parseAndVerifyGitHubWebhook },
        },
        { provide: GITHUB_WEBHOOK_PERSISTENCE, useValue: persistence },
      ],
    }).compile();

    app = module.createNestApplication<NestExpressApplication>(
      new ExpressAdapter(),
      { bodyParser: false, logger },
    );
    configureApiApplication(app, logger, {
      apiJsonBodyLimitBytes: TEST_API_JSON_BODY_LIMIT_BYTES,
      githubWebhookBodyLimitBytes: TEST_GITHUB_WEBHOOK_BODY_LIMIT_BYTES,
    });
    await app.init();
    const httpServer: unknown = app.getHttpServer();
    if (!isHttpServer(httpServer)) {
      throw new Error('Nest did not create an HTTP server');
    }
    server = httpServer;
  });

  beforeEach(() => {
    logLines.length = 0;
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  it('accepts exact signed raw bytes only at the unprefixed path', async () => {
    const rawBody = encodeJson(
      pullRequestPayload('opened', 'Preserve UTF-8 café and ☕ bytes'),
      true,
    );
    const headers = headersFor('pull_request', rawBody);

    const accepted = await request(server)
      .post('/webhooks/github')
      .set(headers)
      .send(rawBody.toString('utf8'));
    expect(accepted.status).toBe(202);
    expect(accepted.body).toMatchObject({
      status: 'accepted',
      outcome: 'processed',
    });

    const prefixed = await request(server)
      .post('/api/webhooks/github')
      .set(headers)
      .send(rawBody.toString('utf8'));
    expect(prefixed.status).toBe(404);
  });

  it('returns 401 for a tampered signature', async () => {
    const rawBody = encodeJson(pullRequestPayload());
    const response = await request(server)
      .post('/webhooks/github')
      .set({
        ...headersFor('pull_request', rawBody),
        'x-hub-signature-256': `sha256=${'0'.repeat(64)}`,
      })
      .send(rawBody.toString('utf8'));

    expect(response.status).toBe(401);
    expect(response.body).toEqual({
      statusCode: 401,
      code: 'GITHUB_WEBHOOK_AUTHENTICATION_FAILED',
      message: 'GitHub webhook authentication failed',
    });
  });

  it('verifies a malformed JSON body signature before attempting JSON parsing', async () => {
    const contentMarker = 'malformed-body-content-must-not-leak';
    const rawBody = Buffer.from(`{"content":"${contentMarker}"`);
    const invalidSignature = `sha256=${'0'.repeat(64)}`;
    const response = await request(server)
      .post('/webhooks/github')
      .set({
        ...headersFor('pull_request', rawBody),
        'x-hub-signature-256': invalidSignature,
      })
      .send(rawBody.toString('utf8'));

    expect(response.status).toBe(401);
    expect(response.body).toEqual({
      statusCode: 401,
      code: 'GITHUB_WEBHOOK_AUTHENTICATION_FAILED',
      message: 'GitHub webhook authentication failed',
    });
    expect(response.text).not.toContain(contentMarker);
    expect(logLines.join('\n')).not.toContain(contentMarker);
    expect(persistence.recordWebhookDelivery).not.toHaveBeenCalled();
  });

  it('returns safe 400 responses for malformed headers and payloads', async () => {
    const validBody = encodeJson(pullRequestPayload());
    const missingHeaderResponse = await request(server)
      .post('/webhooks/github')
      .set({
        'content-type': 'application/json',
        'x-github-event': 'pull_request',
        'x-hub-signature-256': signatureFor(validBody),
      })
      .send(validBody.toString('utf8'));
    expect(missingHeaderResponse.status).toBe(400);

    const malformedBody = Buffer.from(
      '{"body":"repository-content-must-not-leak"',
    );
    const malformedBodyResponse = await request(server)
      .post('/webhooks/github')
      .set(headersFor('pull_request', malformedBody))
      .send(malformedBody.toString('utf8'));
    expect(malformedBodyResponse.status).toBe(400);
    expect(malformedBodyResponse.text).not.toContain(
      'repository-content-must-not-leak',
    );
  });

  it('does not expose signatures, secrets, or repository content in logs or errors', async () => {
    const contentMarker = 'private-repository-content-marker';
    const rawBody = encodeJson({
      action: 'opened',
      number: contentMarker,
    });
    const signature = signatureFor(rawBody);
    const response = await request(server)
      .post('/webhooks/github')
      .set({
        ...headersFor('pull_request', rawBody),
        'x-hub-signature-256': signature,
      })
      .send(rawBody.toString('utf8'));
    const responseBody = response.text;
    const logs = logLines.join('\n');

    expect(response.status).toBe(400);
    expect(responseBody).not.toContain(contentMarker);
    expect(responseBody).not.toContain(signature);
    expect(responseBody).not.toContain(WEBHOOK_SECRET);
    expect(logs).not.toContain(contentMarker);
    expect(logs).not.toContain(signature);
    expect(logs).not.toContain(WEBHOOK_SECRET);
  });

  it('returns a safe 413 when the finite webhook raw-body cap is exceeded', async () => {
    const contentMarker = 'oversized-webhook-content-must-not-leak';
    const rawBody = Buffer.from(
      JSON.stringify({
        contentMarker,
        padding: 'x'.repeat(TEST_GITHUB_WEBHOOK_BODY_LIMIT_BYTES),
      }),
    );
    const signature = signatureFor(rawBody);
    const response = await request(server)
      .post('/webhooks/github')
      .set({
        ...headersFor('pull_request', rawBody),
        'x-hub-signature-256': signature,
      })
      .send(rawBody.toString('utf8'));

    expect(response.status).toBe(413);
    expect(response.body).toEqual({
      statusCode: 413,
      code: 'REQUEST_BODY_TOO_LARGE',
      message: 'Request body exceeds the configured limit',
    });
    const logs = logLines.join('\n');
    expect(response.text).not.toContain(contentMarker);
    expect(response.text).not.toContain(signature);
    expect(logs).not.toContain(contentMarker);
    expect(logs).not.toContain(signature);
    expect(logs).not.toContain(WEBHOOK_SECRET);
    expect(persistence.recordWebhookDelivery).not.toHaveBeenCalled();
  });

  it('keeps ordinary API JSON parsing on its separate small limit', async () => {
    const parsed = await request(server)
      .post('/api/body-probe')
      .send({ message: 'ordinary API JSON' });
    expect(parsed.status).toBe(200);
    expect(parsed.body).toEqual({ message: 'ordinary API JSON' });

    const oversized = await request(server)
      .post('/api/body-probe')
      .send({ padding: 'x'.repeat(TEST_API_JSON_BODY_LIMIT_BYTES) });
    expect(oversized.status).toBe(413);
    expect(oversized.body).toEqual({
      statusCode: 413,
      code: 'REQUEST_BODY_TOO_LARGE',
      message: 'Request body exceeds the configured limit',
    });
  });

  it("configures GitHub's documented 25 MB cap without raising the API cap", () => {
    expect(GITHUB_WEBHOOK_JSON_BODY_LIMIT_BYTES).toBe(25 * 1024 * 1024);
    expect(API_JSON_BODY_LIMIT_BYTES).toBe(100 * 1024);
  });
});
