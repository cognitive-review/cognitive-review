import { createPrivateKey } from 'node:crypto';

import {
  githubAppCredentialsSchema,
  githubRequestTimeoutOptionsSchema,
  installationIdSchema,
} from './outbound-schemas';
import { createCognitiveReviewGitHubClient } from './outbound-client';
import {
  GitHubProviderError,
  toGitHubProviderError,
  validationErrorFromZod,
} from './provider-errors';
import type {
  CognitiveReviewGitHubInstallationClient,
  CognitiveReviewGitHubInstallationClientFactory,
  GitHubAppAdapter,
  GitHubAppAdapterFactory,
  GitHubAppClientFactoryDependencies,
  GitHubAppCredentials,
  GitHubRequestAdapter,
} from './outbound-types';

type UnknownRecord = Readonly<Record<string, unknown>>;

const DEFAULT_GITHUB_REQUEST_TIMEOUT_MS = 20_000;

class GitHubRequestTimeoutError extends Error {
  override readonly name = 'GitHubRequestTimeoutError';

  constructor() {
    super('GitHub request exceeded the configured timeout');
  }
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withRequestTimeout(
  requestAdapter: GitHubRequestAdapter,
  timeoutMs: number,
): GitHubRequestAdapter {
  const timedRequestAdapter: GitHubRequestAdapter = {
    async request(route, parameters) {
      const abortController = new AbortController();
      const timeoutError = new GitHubRequestTimeoutError();
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timeoutHandle = setTimeout(() => {
          abortController.abort(timeoutError);
          reject(timeoutError);
        }, timeoutMs);
      });
      const existingRequestOptions = isRecord(parameters['request'])
        ? parameters['request']
        : {};

      try {
        return await Promise.race([
          requestAdapter.request(route, {
            ...parameters,
            request: {
              ...existingRequestOptions,
              signal: abortController.signal,
            },
          }),
          timeout,
        ]);
      } finally {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }
      }
    },
  };

  return Object.freeze(timedRequestAdapter);
}

const discardOctokitLog = (message: string, additionalInfo?: object): void => {
  void message;
  void additionalInfo;
};

function assertValidGitHubAppPrivateKey(privateKey: string): void {
  try {
    const key = createPrivateKey({ key: privateKey, format: 'pem' });
    if (key.asymmetricKeyType !== 'rsa') {
      throw new Error('GitHub App private keys must use RSA');
    }
  } catch {
    throw new GitHubProviderError({
      code: 'VALIDATION_FAILED',
      kind: 'validation',
      operation: 'create_installation_client',
      message: 'The GitHub App private key configuration is invalid',
      retryable: false,
      status: null,
      retryAfterSeconds: null,
      issues: [
        {
          path: 'privateKey',
          message: 'GitHub App private key must be a valid RSA private key',
        },
      ],
    });
  }
}

const defaultAppAdapterFactory: GitHubAppAdapterFactory = {
  async create(credentials: GitHubAppCredentials): Promise<GitHubAppAdapter> {
    const { App } = await import('@octokit/app');
    const app = new App({
      appId: credentials.appId,
      privateKey: credentials.privateKey,
      log: {
        debug: discardOctokitLog,
        info: discardOctokitLog,
        warn: discardOctokitLog,
        error: discardOctokitLog,
      },
    });

    return {
      async getInstallationRequestAdapter(
        installationId: number,
      ): Promise<GitHubRequestAdapter> {
        const octokit = await app.getInstallationOctokit(installationId);
        return {
          async request(route, parameters) {
            const separator = route.indexOf(' ');
            const response: unknown = await octokit.request({
              ...parameters,
              method: route.slice(0, separator),
              url: route.slice(separator + 1),
            });
            return {
              data: isRecord(response) ? response['data'] : undefined,
            };
          },
        };
      },
    };
  },
};

export function createGitHubAppClientFactory(
  credentials: GitHubAppCredentials,
  dependencies: GitHubAppClientFactoryDependencies = {},
): CognitiveReviewGitHubInstallationClientFactory {
  const credentialsResult = githubAppCredentialsSchema.safeParse(credentials);
  if (!credentialsResult.success) {
    throw validationErrorFromZod(
      'create_installation_client',
      credentialsResult.error,
    );
  }

  assertValidGitHubAppPrivateKey(credentialsResult.data.privateKey);

  const requestTimeoutResult = githubRequestTimeoutOptionsSchema.safeParse({
    requestTimeoutMs:
      dependencies.requestTimeoutMs ?? DEFAULT_GITHUB_REQUEST_TIMEOUT_MS,
  });
  if (!requestTimeoutResult.success) {
    throw validationErrorFromZod(
      'create_installation_client',
      requestTimeoutResult.error,
    );
  }

  const validatedCredentials = Object.freeze({
    appId: credentialsResult.data.appId,
    privateKey: credentialsResult.data.privateKey,
  });
  const appAdapterFactory =
    dependencies.appAdapterFactory ?? defaultAppAdapterFactory;
  let appAdapterPromise: Promise<GitHubAppAdapter> | undefined;
  const installationClients = new Map<
    number,
    Promise<CognitiveReviewGitHubInstallationClient>
  >();

  const loadAppAdapter = async (): Promise<GitHubAppAdapter> => {
    if (appAdapterPromise === undefined) {
      const pendingAdapter = appAdapterFactory.create(validatedCredentials);
      appAdapterPromise = pendingAdapter;
      void pendingAdapter.catch(() => {
        if (appAdapterPromise === pendingAdapter) {
          appAdapterPromise = undefined;
        }
      });
    }
    return await appAdapterPromise;
  };

  return Object.freeze({
    async forInstallation(installationId: number) {
      const installationIdResult =
        installationIdSchema.safeParse(installationId);
      if (!installationIdResult.success) {
        throw validationErrorFromZod(
          'create_installation_client',
          installationIdResult.error,
        );
      }

      const validatedInstallationId = installationIdResult.data;
      let clientPromise = installationClients.get(validatedInstallationId);
      if (clientPromise === undefined) {
        clientPromise = (async () => {
          const appAdapter = await loadAppAdapter();
          const requestAdapter = await appAdapter.getInstallationRequestAdapter(
            validatedInstallationId,
          );
          return createCognitiveReviewGitHubClient({
            appId: validatedCredentials.appId,
            requestAdapter: withRequestTimeout(
              requestAdapter,
              requestTimeoutResult.data.requestTimeoutMs,
            ),
          });
        })();
        installationClients.set(validatedInstallationId, clientPromise);
      }

      try {
        return await clientPromise;
      } catch (error: unknown) {
        if (
          installationClients.get(validatedInstallationId) === clientPromise
        ) {
          installationClients.delete(validatedInstallationId);
        }
        throw toGitHubProviderError(error, 'create_installation_client');
      }
    },
  });
}
