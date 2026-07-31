import applicationConfig from './namespaces/application.config';
import databaseConfig from './namespaces/database.config';
import githubConfig from './namespaces/github.config';
import openRouterConfig from './namespaces/open-router.config';
import repositoryAnalysisConfig from './namespaces/repository-analysis.config';
import sessionConfig from './namespaces/session.config';

const validEnvironment = (): NodeJS.ProcessEnv => ({
  APP_URL: 'http://localhost:3000',
  DATABASE_URL:
    'postgresql://postgres:postgres@localhost:55432/cognitive_review',
  DEPLOYMENT_MODE: 'self_hosted',
  GITHUB_APP_ID: '12345',
  GITHUB_CLIENT_ID: 'Iv1.client-id',
  GITHUB_CLIENT_SECRET: 'synthetic-github-client-secret',
  GITHUB_PRIVATE_KEY:
    '-----BEGIN RSA PRIVATE KEY-----\\nsynthetic-key-material\\n-----END RSA PRIVATE KEY-----',
  GITHUB_WEBHOOK_SECRET: 'synthetic-github-webhook-secret',
  NODE_ENV: 'test',
  OPENROUTER_API_KEY: 'synthetic-openrouter-api-key',
  PORT: '43123',
  SESSION_SECRET: 'synthetic-session-secret-at-least-32-characters',
});

describe('configuration namespaces', () => {
  const originalEnvironment = process.env;

  beforeEach(() => {
    process.env = validEnvironment();
  });

  afterAll(() => {
    process.env = originalEnvironment;
  });

  it('maps validated environment values to focused namespaces', () => {
    expect(applicationConfig()).toEqual({
      deploymentMode: 'self_hosted',
      nodeEnvironment: 'test',
      port: 43_123,
      url: 'http://localhost:3000',
    });
    expect(databaseConfig()).toEqual({
      url: 'postgresql://postgres:postgres@localhost:55432/cognitive_review',
    });
    expect(githubConfig()).toEqual({
      appId: '12345',
      clientId: 'Iv1.client-id',
      clientSecret: 'synthetic-github-client-secret',
      privateKey:
        '-----BEGIN RSA PRIVATE KEY-----\nsynthetic-key-material\n-----END RSA PRIVATE KEY-----',
      webhookSecret: 'synthetic-github-webhook-secret',
    });
    expect(openRouterConfig()).toEqual({
      apiKey: 'synthetic-openrouter-api-key',
      credentialSource: 'environment',
      encryptionMasterKey: undefined,
      model: 'anthropic/claude-sonnet-4',
    });
    expect(repositoryAnalysisConfig()).toEqual({
      maxDiffCharacters: 150_000,
      maxFiles: 30,
      maxTotalSourceCharacters: 300_000,
    });
    expect(sessionConfig()).toEqual({
      secret: 'synthetic-session-secret-at-least-32-characters',
    });
  });

  it('uses installation credentials for OpenRouter in SaaS mode', () => {
    process.env = {
      ...validEnvironment(),
      DEPLOYMENT_MODE: 'saas',
      ENCRYPTION_MASTER_KEY:
        'synthetic-encryption-master-key-at-least-32-characters',
    };
    delete process.env['OPENROUTER_API_KEY'];

    expect(openRouterConfig()).toEqual({
      credentialSource: 'installation',
      encryptionMasterKey:
        'synthetic-encryption-master-key-at-least-32-characters',
      model: 'anthropic/claude-sonnet-4',
    });
  });
});
