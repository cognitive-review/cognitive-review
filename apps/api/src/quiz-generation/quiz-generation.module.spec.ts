import { generateKeyPairSync } from 'node:crypto';

import { Test } from '@nestjs/testing';

import { DatabaseService } from '../database/database.service';
import { GITHUB_INSTALLATION_CLIENT_FACTORY } from '../github-check-runs/github-check-run-dispatcher.ports';
import {
  QUIZ_CHECK_RUN_DELIVERY_BATCH_DISPATCHER,
  QUIZ_CHECK_RUN_DELIVERY_PERSISTENCE,
} from './quiz-check-run-delivery-dispatcher.ports';
import {
  QUIZ_GENERATION_BATCH_DISPATCHER,
  QUIZ_GENERATION_CHECK_RUN_OUTBOX,
  QUIZ_GENERATION_CREDENTIAL_PROVIDER,
  QUIZ_GENERATION_JOB_PERSISTENCE,
  QUIZ_GENERATOR,
} from './quiz-generation-dispatcher.ports';
import { QuizGenerationModule } from './quiz-generation.module';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2_048,
  privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
  publicKeyEncoding: { format: 'pem', type: 'spki' },
});

function validEnvironment(): NodeJS.ProcessEnv {
  return {
    APP_URL: 'http://localhost:3000',
    DATABASE_URL:
      'postgresql://postgres:postgres@localhost:55432/cognitive_review',
    DEPLOYMENT_MODE: 'self_hosted',
    GITHUB_APP_ID: '12345',
    GITHUB_CLIENT_ID: 'Iv1.client-id',
    GITHUB_CLIENT_SECRET: 'synthetic-github-client-secret',
    GITHUB_PRIVATE_KEY: privateKey,
    GITHUB_WEBHOOK_SECRET: 'synthetic-github-webhook-secret',
    NODE_ENV: 'test',
    OPENROUTER_API_KEY: 'synthetic-openrouter-api-key',
    SESSION_SECRET: 'synthetic-session-secret-at-least-32-characters',
  };
}

describe('QuizGenerationModule', () => {
  const originalEnvironment = process.env;

  beforeEach(() => {
    process.env = validEnvironment();
  });

  afterAll(() => {
    process.env = originalEnvironment;
  });

  it('wires generation and durable Check Run delivery through shared persistence', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [QuizGenerationModule],
    })
      .overrideProvider(DatabaseService)
      .useValue({ db: {} })
      .overrideProvider(GITHUB_INSTALLATION_CLIENT_FACTORY)
      .useValue({ forInstallation: jest.fn() })
      .compile();

    expect(moduleRef.get(QUIZ_GENERATION_BATCH_DISPATCHER)).toBeDefined();
    expect(
      moduleRef.get(QUIZ_CHECK_RUN_DELIVERY_BATCH_DISPATCHER),
    ).toBeDefined();
    expect(moduleRef.get(QUIZ_GENERATION_JOB_PERSISTENCE)).toBeDefined();
    expect(moduleRef.get(QUIZ_GENERATION_CREDENTIAL_PROVIDER)).toBeDefined();
    expect(moduleRef.get(QUIZ_GENERATOR)).toBeDefined();
    expect(moduleRef.get(QUIZ_GENERATION_CHECK_RUN_OUTBOX)).toBe(
      moduleRef.get(QUIZ_CHECK_RUN_DELIVERY_PERSISTENCE),
    );

    await moduleRef.close();
  });
});
