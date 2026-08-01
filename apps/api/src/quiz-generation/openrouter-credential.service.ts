import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { z } from 'zod';

import openRouterConfig from '../configuration/namespaces/open-router.config';
import { OpenRouterCredentialCipher } from './openrouter-credential-cipher';
import {
  OPENROUTER_CREDENTIAL_READER,
  type OpenRouterCredentialReader,
  type QuizGenerationCredentialProvider,
} from './openrouter-credential.ports';

const installationIdSchema = z.number().int().positive();

export type OpenRouterCredentialResolutionErrorCode =
  | 'INVALID_GITHUB_INSTALLATION_ID'
  | 'OPENROUTER_CREDENTIAL_MISSING'
  | 'OPENROUTER_CREDENTIAL_UNAVAILABLE';

export class OpenRouterCredentialResolutionError extends Error {
  readonly retryable = false;

  constructor(readonly code: OpenRouterCredentialResolutionErrorCode) {
    super('The OpenRouter credential is not available');
    this.name = 'OpenRouterCredentialResolutionError';
  }
}

@Injectable()
export class OpenRouterCredentialService implements QuizGenerationCredentialProvider {
  private readonly cipher: OpenRouterCredentialCipher | null;

  constructor(
    @Inject(openRouterConfig.KEY)
    private readonly configuration: ConfigType<typeof openRouterConfig>,
    @Inject(OPENROUTER_CREDENTIAL_READER)
    private readonly reader: OpenRouterCredentialReader,
  ) {
    this.cipher =
      configuration.credentialSource === 'installation'
        ? new OpenRouterCredentialCipher(configuration.encryptionMasterKey)
        : null;
  }

  async resolve(installationId: number): Promise<string> {
    const parsedInstallationId = installationIdSchema.safeParse(installationId);
    if (!parsedInstallationId.success) {
      throw new OpenRouterCredentialResolutionError(
        'INVALID_GITHUB_INSTALLATION_ID',
      );
    }

    if (this.configuration.credentialSource === 'environment') {
      return this.configuration.apiKey;
    }

    const stored = await this.reader.findByInstallationId(
      parsedInstallationId.data,
    );
    if (stored === null) {
      throw new OpenRouterCredentialResolutionError(
        'OPENROUTER_CREDENTIAL_MISSING',
      );
    }

    try {
      return this.cipher?.decrypt(stored) ?? this.unavailableCredential();
    } catch {
      throw new OpenRouterCredentialResolutionError(
        'OPENROUTER_CREDENTIAL_UNAVAILABLE',
      );
    }
  }

  private unavailableCredential(): never {
    throw new OpenRouterCredentialResolutionError(
      'OPENROUTER_CREDENTIAL_UNAVAILABLE',
    );
  }
}
