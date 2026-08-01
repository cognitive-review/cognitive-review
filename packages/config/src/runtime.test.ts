import { describe, expect, it } from 'vitest';

import { RuntimeConfigurationError } from './errors';
import {
  DEFAULT_OPENROUTER_MODEL,
  parseRuntimeEnvironment,
  safeParseRuntimeEnvironment,
  type RuntimeEnvironment,
} from './runtime';

const commonEnvironment = (): RuntimeEnvironment => ({
  DATABASE_URL:
    'postgresql://postgres:postgres@localhost:5432/cognitive_review',
  APP_URL: 'http://localhost:3000',
  SESSION_SECRET: 'session-secret-that-is-at-least-32-characters',
  GITHUB_APP_ID: '12345',
  GITHUB_CLIENT_ID: 'Iv1.client-id',
  GITHUB_CLIENT_SECRET: 'github-client-secret',
  GITHUB_PRIVATE_KEY:
    '-----BEGIN RSA PRIVATE KEY-----\\nprivate-key-material\\n-----END RSA PRIVATE KEY-----',
  GITHUB_WEBHOOK_SECRET: 'github-webhook-secret',
});

describe('runtime environment configuration', () => {
  it('parses self-hosted configuration and applies documented defaults', () => {
    const configuration = parseRuntimeEnvironment({
      ...commonEnvironment(),
      DEPLOYMENT_MODE: 'self_hosted',
      OPENROUTER_API_KEY: 'sk-or-self-hosted',
    });

    expect(configuration).toEqual({
      nodeEnvironment: 'development',
      port: 3000,
      databaseUrl:
        'postgresql://postgres:postgres@localhost:5432/cognitive_review',
      appUrl: 'http://localhost:3000',
      sessionSecret: 'session-secret-that-is-at-least-32-characters',
      githubAppId: 12_345,
      githubClientId: 'Iv1.client-id',
      githubClientSecret: 'github-client-secret',
      githubPrivateKey:
        '-----BEGIN RSA PRIVATE KEY-----\nprivate-key-material\n-----END RSA PRIVATE KEY-----',
      githubWebhookSecret: 'github-webhook-secret',
      defaultOpenRouterModel: DEFAULT_OPENROUTER_MODEL,
      repositoryAnalysisLimits: {
        maxDiffCharacters: 150_000,
        maxFiles: 30,
        maxTotalSourceCharacters: 300_000,
      },
      deploymentMode: 'self_hosted',
      encryptionMasterKey: undefined,
      openRouterApiKey: 'sk-or-self-hosted',
    });
  });

  it('allows SaaS mode without a global OpenRouter key and requires encryption', () => {
    const configuration = parseRuntimeEnvironment({
      ...commonEnvironment(),
      DEPLOYMENT_MODE: 'saas',
      ENCRYPTION_MASTER_KEY: 'encryption-master-key-with-32-characters',
    });

    expect(configuration.deploymentMode).toBe('saas');
    expect(configuration.encryptionMasterKey).toBe(
      'encryption-master-key-with-32-characters',
    );
    expect('openRouterApiKey' in configuration).toBe(false);
  });

  it('does not surface or use an accidental global OpenRouter key in SaaS mode', () => {
    const configuration = parseRuntimeEnvironment({
      ...commonEnvironment(),
      DEPLOYMENT_MODE: 'saas',
      ENCRYPTION_MASTER_KEY: 'encryption-master-key-with-32-characters',
      OPENROUTER_API_KEY: 'sk-or-should-not-be-used',
    });

    expect('openRouterApiKey' in configuration).toBe(false);
    expect(JSON.stringify(configuration)).not.toContain(
      'sk-or-should-not-be-used',
    );
  });

  it('accepts model and repository-analysis limit overrides', () => {
    const configuration = parseRuntimeEnvironment({
      ...commonEnvironment(),
      DEPLOYMENT_MODE: 'self_hosted',
      OPENROUTER_API_KEY: 'sk-or-self-hosted',
      NODE_ENV: 'production',
      APP_URL: 'https://app.cognitivereview.dev',
      PORT: '43123',
      DEFAULT_OPENROUTER_MODEL: 'openai/gpt-5',
      MAX_DIFF_CHARACTERS: '1000',
      MAX_FILES: '12',
      MAX_TOTAL_SOURCE_CHARACTERS: '5000',
    });

    expect(configuration.defaultOpenRouterModel).toBe('openai/gpt-5');
    expect(configuration.nodeEnvironment).toBe('production');
    expect(configuration.port).toBe(43_123);
    expect(configuration.repositoryAnalysisLimits).toEqual({
      maxDiffCharacters: 1000,
      maxFiles: 12,
      maxTotalSourceCharacters: 5000,
    });
  });

  it('rejects a default model ID that cannot fit quiz persistence', () => {
    const result = safeParseRuntimeEnvironment({
      ...commonEnvironment(),
      DEPLOYMENT_MODE: 'self_hosted',
      OPENROUTER_API_KEY: 'sk-or-self-hosted',
      DEFAULT_OPENROUTER_MODEL: 'm'.repeat(256),
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual(
        expect.objectContaining({ path: 'DEFAULT_OPENROUTER_MODEL' }),
      );
    }
  });

  it('requires an OpenRouter key only in self-hosted mode', () => {
    const result = safeParseRuntimeEnvironment({
      ...commonEnvironment(),
      DEPLOYMENT_MODE: 'self_hosted',
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(RuntimeConfigurationError);
      expect(result.error.code).toBe('INVALID_RUNTIME_CONFIGURATION');
      expect(result.error.issues.map((issue) => issue.path)).toContain(
        'OPENROUTER_API_KEY',
      );
      expect(
        result.error.issues.filter(
          (issue) => issue.path === 'OPENROUTER_API_KEY',
        ),
      ).toEqual([
        {
          path: 'OPENROUTER_API_KEY',
          message: 'OPENROUTER_API_KEY is required',
        },
      ]);
      expect(result.error.message).toContain(
        '[OPENROUTER_API_KEY] OPENROUTER_API_KEY is required',
      );
    }
  });

  it('requires the encryption key only in SaaS mode', () => {
    const result = safeParseRuntimeEnvironment({
      ...commonEnvironment(),
      DEPLOYMENT_MODE: 'saas',
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.path)).toContain(
        'ENCRYPTION_MASTER_KEY',
      );
    }
  });

  it('returns typed validation errors without exposing secret values', () => {
    const secrets = {
      session: 'do-not-expose-session',
      githubClient: 'do-not-expose-github-client-secret',
      githubPrivate: 'do-not-expose-private-key',
      githubWebhook: 'do-not-expose-webhook-secret',
      openRouter: 'do-not-expose-openrouter-key',
    };
    const result = safeParseRuntimeEnvironment({
      ...commonEnvironment(),
      DEPLOYMENT_MODE: 'self_hosted',
      SESSION_SECRET: secrets.session,
      GITHUB_CLIENT_SECRET: secrets.githubClient,
      GITHUB_PRIVATE_KEY: secrets.githubPrivate,
      GITHUB_WEBHOOK_SECRET: secrets.githubWebhook,
      OPENROUTER_API_KEY: secrets.openRouter,
      MAX_FILES: 'not-an-integer',
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      const serializedError = JSON.stringify(result.error);

      for (const secret of Object.values(secrets)) {
        expect(result.error.message).not.toContain(secret);
        expect(serializedError).not.toContain(secret);
      }
      expect(result.error.issues.map((issue) => issue.path)).toEqual(
        expect.arrayContaining(['SESSION_SECRET', 'MAX_FILES']),
      );
    }
  });

  it.each([
    ['DATABASE_URL', 'https://example.com'],
    ['DATABASE_URL', 'not a URL'],
    ['APP_URL', 'ftp://example.com'],
    ['APP_URL', 'http://example.com'],
    ['APP_URL', 'https://user:secret@example.com'],
    ['APP_URL', `https://example.com/${'a'.repeat(2_048)}`],
    ['APP_URL', 'not a URL'],
    ['GITHUB_APP_ID', 'not-a-number'],
    ['GITHUB_APP_ID', '0'],
    ['GITHUB_APP_ID', '9007199254740992'],
    ['DEPLOYMENT_MODE', 'preview'],
    ['NODE_ENV', 'preview'],
    ['PORT', '0'],
    ['PORT', '65536'],
    ['MAX_DIFF_CHARACTERS', '0'],
    ['MAX_FILES', '1.5'],
    ['MAX_FILES', '76'],
  ])('rejects an invalid %s boundary value', (name, value) => {
    const result = safeParseRuntimeEnvironment({
      ...commonEnvironment(),
      DEPLOYMENT_MODE: 'self_hosted',
      OPENROUTER_API_KEY: 'sk-or-self-hosted',
      [name]: value,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.path)).toContain(name);
    }
  });

  it('rejects a loopback HTTP APP_URL in production', () => {
    const result = safeParseRuntimeEnvironment({
      ...commonEnvironment(),
      APP_URL: 'http://localhost:3000',
      DEPLOYMENT_MODE: 'self_hosted',
      NODE_ENV: 'production',
      OPENROUTER_API_KEY: 'sk-or-self-hosted',
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual(
        expect.objectContaining({ path: 'APP_URL' }),
      );
    }
  });

  it('throws the typed runtime error from the strict parse API', () => {
    expect(() =>
      parseRuntimeEnvironment({
        ...commonEnvironment(),
        DEPLOYMENT_MODE: 'self_hosted',
      }),
    ).toThrow(RuntimeConfigurationError);
  });
});
