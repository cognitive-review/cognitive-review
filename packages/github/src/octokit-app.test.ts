import { generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  createGitHubAppClientFactory,
  type GitHubAppAdapter,
  type GitHubAppAdapterFactory,
  type GitHubAppCredentials,
  type GitHubRequestAdapter,
} from './index';
import { GitHubProviderError } from './provider-errors';

const PRIVATE_KEY = generateKeyPairSync('rsa', {
  modulusLength: 2_048,
})
  .privateKey.export({ format: 'pem', type: 'pkcs8' })
  .toString();

const MALFORMED_PRIVATE_KEY = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'c3ludGhldGljLW5vdC1hLXJlYWwta2V5',
  '-----END RSA PRIVATE KEY-----',
].join('\n');

const NON_RSA_PRIVATE_KEY = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
})
  .privateKey.export({ format: 'pem', type: 'pkcs8' })
  .toString();

const unusedRequestAdapter: GitHubRequestAdapter = {
  async request() {
    await Promise.resolve();
    return { data: null };
  },
};

class RecordingAppAdapterFactory implements GitHubAppAdapterFactory {
  readonly credentials: GitHubAppCredentials[] = [];
  readonly installationIds: number[] = [];

  async create(credentials: GitHubAppCredentials): Promise<GitHubAppAdapter> {
    await Promise.resolve();
    this.credentials.push(credentials);
    return {
      getInstallationRequestAdapter: async (installationId) => {
        await Promise.resolve();
        this.installationIds.push(installationId);
        return unusedRequestAdapter;
      },
    };
  }
}

async function captureProviderError(
  operation: Promise<unknown> | (() => unknown),
): Promise<GitHubProviderError> {
  try {
    if (typeof operation === 'function') {
      operation();
    } else {
      await operation;
    }
  } catch (error: unknown) {
    if (error instanceof GitHubProviderError) {
      return error;
    }

    throw error;
  }

  throw new Error('Expected a GitHubProviderError');
}

describe('GitHub App installation client factory', () => {
  it('creates and caches installation-scoped clients without exposing credentials', async () => {
    const appAdapterFactory = new RecordingAppAdapterFactory();
    const factory = createGitHubAppClientFactory(
      { appId: 12_345, privateKey: PRIVATE_KEY },
      { appAdapterFactory },
    );

    expect(appAdapterFactory.credentials).toHaveLength(0);
    const [first, second] = await Promise.all([
      factory.forInstallation(67_890),
      factory.forInstallation(67_890),
    ]);

    expect(first).toBe(second);
    expect(appAdapterFactory.credentials).toEqual([
      { appId: 12_345, privateKey: PRIVATE_KEY },
    ]);
    expect(appAdapterFactory.installationIds).toEqual([67_890]);
    expect(JSON.stringify(factory)).not.toContain(PRIVATE_KEY);
    expect(JSON.stringify(first)).not.toContain(PRIVATE_KEY);
    expect('privateKey' in first).toBe(false);
    expect(Object.isFrozen(factory)).toBe(true);
  });

  it('creates distinct clients for distinct immutable installation IDs', async () => {
    const appAdapterFactory = new RecordingAppAdapterFactory();
    const factory = createGitHubAppClientFactory(
      { appId: 12_345, privateKey: PRIVATE_KEY },
      { appAdapterFactory },
    );

    const first = await factory.forInstallation(67_890);
    const second = await factory.forInstallation(67_891);

    expect(first).not.toBe(second);
    expect(appAdapterFactory.credentials).toHaveLength(1);
    expect(appAdapterFactory.installationIds).toEqual([67_890, 67_891]);
  });

  it.each([
    { label: 'zero App ID', appId: 0, privateKey: PRIVATE_KEY },
    {
      label: 'unsafe App ID',
      appId: Number.MAX_SAFE_INTEGER + 1,
      privateKey: PRIVATE_KEY,
    },
    { label: 'empty private key', appId: 12_345, privateKey: '' },
    {
      label: 'non-PEM private key',
      appId: 12_345,
      privateKey: 'synthetic-private-key',
    },
  ])('rejects $label without invoking Octokit', async (testCase) => {
    const appAdapterFactory = new RecordingAppAdapterFactory();
    const error = await captureProviderError(() =>
      createGitHubAppClientFactory(
        { appId: testCase.appId, privateKey: testCase.privateKey },
        { appAdapterFactory },
      ),
    );

    expect(error).toMatchObject({
      code: 'VALIDATION_FAILED',
      kind: 'validation',
      operation: 'create_installation_client',
    });
    expect(appAdapterFactory.credentials).toHaveLength(0);
    if (testCase.privateKey.length > 0) {
      expect(JSON.stringify(error)).not.toContain(testCase.privateKey);
    }
  });

  it.each([
    ['malformed PEM contents', MALFORMED_PRIVATE_KEY],
    ['non-RSA private key', NON_RSA_PRIVATE_KEY],
  ])(
    'cryptographically rejects %s during default factory construction',
    async (_label, privateKey) => {
      const error = await captureProviderError(() =>
        createGitHubAppClientFactory({ appId: 12_345, privateKey }),
      );

      expect(error).toMatchObject({
        code: 'VALIDATION_FAILED',
        kind: 'validation',
        operation: 'create_installation_client',
        retryable: false,
        status: null,
      });
      expect(error.issues).toEqual([
        {
          path: 'privateKey',
          message: 'GitHub App private key must be a valid RSA private key',
        },
      ]);
      expect(JSON.stringify(error)).not.toContain(privateKey);
    },
  );

  it.each([0, -1, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid installation ID %s before invoking Octokit',
    async (installationId) => {
      const appAdapterFactory = new RecordingAppAdapterFactory();
      const factory = createGitHubAppClientFactory(
        { appId: 12_345, privateKey: PRIVATE_KEY },
        { appAdapterFactory },
      );

      const error = await captureProviderError(
        factory.forInstallation(installationId),
      );

      expect(error).toMatchObject({
        code: 'VALIDATION_FAILED',
        kind: 'validation',
      });
      expect(appAdapterFactory.credentials).toHaveLength(0);
    },
  );

  it('redacts credentials when Octokit installation authentication fails', async () => {
    class SyntheticAuthenticationError extends Error {
      readonly status = 401;
      readonly request = {
        headers: { authorization: 'Bearer synthetic-installation-token' },
      };
      readonly response = {
        status: 401,
        headers: {},
        data: { private_key: PRIVATE_KEY },
      };

      constructor() {
        super(`Bad credentials ${PRIVATE_KEY}`);
      }
    }

    const appAdapterFactory: GitHubAppAdapterFactory = {
      async create() {
        await Promise.resolve();
        throw new SyntheticAuthenticationError();
      },
    };
    const factory = createGitHubAppClientFactory(
      { appId: 12_345, privateKey: PRIVATE_KEY },
      { appAdapterFactory },
    );

    const error = await captureProviderError(factory.forInstallation(67_890));
    const serialized = JSON.stringify(error);

    expect(error).toMatchObject({
      code: 'AUTHENTICATION_FAILED',
      kind: 'authentication',
      retryable: false,
      status: 401,
    });
    expect(serialized).not.toContain(PRIVATE_KEY);
    expect(serialized).not.toContain('synthetic-installation-token');
    expect(serialized).not.toContain('private_key');
  });
});
